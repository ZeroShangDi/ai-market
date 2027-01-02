"""Exercise the hub media boundary without loading native audio/model dependencies."""
import __future__
import ast
import json
import logging
from pathlib import Path
from types import SimpleNamespace
import unittest


class Frame:
    def __init__(self, text=''):
        self.id = 1
        self.text = text


class Processor:
    def __init__(self):
        self.frames = []

    async def process_frame(self, frame, direction):
        pass

    async def push_frame(self, frame, direction):
        self.frames.append(frame)


class HubStreamTests(unittest.IsolatedAsyncioTestCase):
    async def run_stream(self, events, legacy=None, playback=None):
        namespace = {'FrameProcessor': Processor, 'FrameDirection': SimpleNamespace(DOWNSTREAM=1), 'json': json, 'logging': logging}
        for name in ['LLMContextFrame', 'TextFrame', 'LLMFullResponseStartFrame', 'LLMFullResponseEndFrame']:
            namespace[name] = type(name, (Frame,), {})
        connection = SimpleNamespace(events=[], send_app_message=lambda event: connection.events.append(event))
        test = self

        class Response:
            headers = {'content-type': 'application/json' if legacy is not None else 'application/x-ndjson'}

            async def __aenter__(self):
                return self

            async def __aexit__(self, *args):
                pass

            def raise_for_status(self):
                pass

            async def aread(self):
                return json.dumps({'text': legacy}).encode()

            async def aiter_lines(self):
                for index, event in enumerate(events):
                    if index == 1:
                        test.assertTrue(any(type(f).__name__ == 'TextFrame' for f in processor.frames), 'first sentence must precede stream completion')
                    yield json.dumps(event)

        class Client(Response):
            def __init__(self, **kwargs):
                pass

            def stream(self, method, url, **kwargs):
                test.assertEqual(kwargs['json']['agent'], 'selected')
                test.assertTrue(kwargs['json']['stream'])
                test.request = kwargs['json']
                return Response()

        namespace['httpx'] = SimpleNamespace(AsyncClient=Client, Timeout=lambda seconds, **kwargs: (seconds, kwargs))
        tree = ast.parse((Path(__file__).parents[1] / 'src/voice_service/pipeline.py').read_text())
        cls = next(node for node in tree.body if isinstance(node, ast.ClassDef) and node.name == 'HubDialogue')
        exec(compile(ast.Module(body=[cls], type_ignores=[]), 'pipeline.py', 'exec', flags=__future__.annotations.compiler_flag), namespace)
        self.dialogue = namespace["HubDialogue"]
        processor = namespace['HubDialogue'](connection, 'http://hub', 'test', 'selected', 'call', playback)
        frame = namespace['LLMContextFrame']()
        frame.context = SimpleNamespace(get_messages=lambda: [{'role':'user','content':'你好'}], set_messages=lambda rows: None)
        await processor.process_frame(frame, 1)
        return processor.frames, connection.events

    async def test_stream_does_not_repeat_final_answer(self):
        frames, events = await self.run_stream([
            {'type': 'delta', 'text': '第一句。'},
            {'type': 'delta', 'text': '第二句。'},
            {'type': 'done', 'text': '第一句。第二句。'},
        ])
        self.assertEqual([f.text for f in frames if type(f).__name__ == 'TextFrame'], ['第一句。', '第二句。'])
        self.assertEqual(type(frames[-1]).__name__, 'LLMFullResponseEndFrame')
        self.assertFalse(any(e.get('state') == 'error' for e in events))

    async def test_truncation_closes_generation_and_warns_without_hanging_up(self):
        with self.assertLogs('uvicorn.error', 'WARNING') as logs:
            frames, events = await self.run_stream([{'type': 'delta', 'text': '第一句。'}])
        self.assertEqual(type(frames[-1]).__name__, 'LLMFullResponseEndFrame')
        self.assertEqual(events[-1]['state'], 'warning')
        self.assertIn('voice_turn_failed exception=RuntimeError', logs.output[0])
        self.assertNotIn('第一句', logs.output[0])

    async def test_error_event_distinct_from_missing_done(self):
        with self.assertLogs('uvicorn.error', 'WARNING') as logs:
            await self.run_stream([{'type': 'error', 'text': 'private'}])
            await self.run_stream([])
        self.assertIn('stage=hub_error', logs.output[0])
        self.assertNotIn('private', logs.output[0])
        self.assertIn('stage=missing_done', logs.output[1])

    async def test_call_history_keeps_opening_and_recent_replies(self):
        await self.run_stream([{'type': 'done', 'text': 'ok'}])
        rows = [{'role': 'user' if i % 2 == 0 else 'assistant', 'content': str(i)} for i in range(100)]
        self.assertEqual(self.dialogue.history(rows), rows)
        long = self.dialogue.history(rows * 8)
        self.assertEqual(len(long), 256)
        self.assertEqual((long[0], long[-1]), (rows[0], rows[-1]))

    async def test_async_result_is_in_the_next_model_request(self):
        playback = SimpleNamespace(take_context=lambda: [{'role':'assistant','content':'已处理'}])
        await self.run_stream([{'type':'done','text':'回复'}], playback=playback)
        self.assertEqual(self.request['history'], [{'role':'assistant','content':'已处理'}])
        self.assertEqual(self.request['text'], '你好')

    async def test_structured_hub_codes_do_not_log_payloads(self):
        for code, stage in [('VOICE_MODEL_FAILED', 'hub_model'), ('VOICE_ROUTE_FAILED', 'hub_route'),
                            ('VOICE_OUTCOME_UNKNOWN', 'outcome_unknown'), ('private-detail', 'hub_error')]:
            with self.assertLogs('uvicorn.error', 'WARNING') as logs:
                await self.run_stream([{'type':'error', 'error':code}])
            self.assertIn('stage=' + stage, logs.output[0])
            self.assertNotIn('private-detail', logs.output[0])

    async def test_nonstreaming_task_and_older_hub_reply(self):
        for events, legacy in [([{'type': 'done', 'text': '任务完成。'}], None), ([], '旧接口。')]:
            frames, _ = await self.run_stream(events, legacy)
            self.assertEqual(len([f for f in frames if type(f).__name__ == 'TextFrame']), 1)


if __name__ == '__main__':
    unittest.main()
