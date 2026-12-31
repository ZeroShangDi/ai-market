"""Per-call playback arbitration. No knowledge of tasks or message delivery."""
import asyncio
from collections import OrderedDict, deque
from uuid import uuid4
from time import monotonic

from pipecat.frames.frames import (
    BotStartedSpeakingFrame, BotStoppedSpeakingFrame, CancelFrame, EndFrame,
    ErrorFrame, InterruptionFrame, LLMFullResponseStartFrame, LLMFullResponseEndFrame,
    StartFrame, TTSSpeakFrame, UserStartedSpeakingFrame, UserStoppedSpeakingFrame,
    VADUserStartedSpeakingFrame, VADUserStoppedSpeakingFrame,
)
from pipecat.processors.frame_processor import FrameDirection, FrameProcessor


class CallPlayback(FrameProcessor):
    def __init__(self, greeting):
        super().__init__()
        self.greeting = greeting
        self.pending = OrderedDict()
        self.seen = deque(maxlen=128)
        # Pending context is independent of playback. An interruption may drop audio.
        self.context_updates = OrderedDict()
        self.waiting = False
        self.user = self.bot = self.generating = False
        self.ready_at = monotonic() + 2
        self.loop_task = None

    def enqueue(self, text, key=None, context_text=None):
        key = key or str(uuid4())
        if key in self.seen or key in self.pending:
            return True
        if len(self.pending) >= 10:
            return False
        if context_text:
            self.context_updates[key] = context_text
            if len(self.context_updates) > 128:
                self.context_updates.popitem(last=False)
        self.pending[key] = TTSSpeakFrame(text, append_to_context=not context_text)
        self.seen.append(key)
        return True

    def take_context(self):
        rows = [{"role": "assistant", "content": text} for text in self.context_updates.values()]
        self.context_updates.clear()
        return rows

    def withdraw(self, key):
        # A cancel may overtake a slow enqueue request.
        self.pending.pop(key, None)
        self.context_updates.pop(key, None)
        if key not in self.seen:
            self.seen.append(key)

    def observe(self, frame):
        now = monotonic()
        if isinstance(frame, (VADUserStartedSpeakingFrame, UserStartedSpeakingFrame)):
            self.greeting = ''
            self.user = True
        elif isinstance(frame, (VADUserStoppedSpeakingFrame, UserStoppedSpeakingFrame)):
            self.user = False
            self.ready_at = now + 4  # give ASR time even on a slow first turn
        elif isinstance(frame, LLMFullResponseStartFrame):
            self.generating = True
        elif isinstance(frame, LLMFullResponseEndFrame):
            self.generating = False
            if not self.bot:
                self.ready_at = now + 4
        elif isinstance(frame, BotStartedSpeakingFrame):
            self.bot = True
        elif isinstance(frame, BotStoppedSpeakingFrame):
            self.bot = False
            self.ready_at = now + 1.2
        elif isinstance(frame, (InterruptionFrame, ErrorFrame)):
            self.generating = False
            self.ready_at = now + 1.2

    def next_speech(self):
        if self.waiting or self.user or self.bot or self.generating or monotonic() < self.ready_at:
            return None
        if self.pending:
            self.greeting = ''
            _, frame = self.pending.popitem(last=False)
        elif self.greeting:
            frame = TTSSpeakFrame(self.greeting, append_to_context=False)
            self.greeting = ''
        else:
            return None
        self.ready_at = monotonic() + 6  # bound the wait if synthesis fails
        return frame

    async def drain(self):
        while True:
            await asyncio.sleep(.1)
            frame = self.next_speech()
            if frame:
                await self.push_frame(frame)

    async def process_frame(self, frame, direction):
        await super().process_frame(frame, direction)
        self.observe(frame)
        if direction == FrameDirection.DOWNSTREAM and isinstance(frame, TTSSpeakFrame):
            self.enqueue(frame.text)
            return
        if isinstance(frame, (EndFrame, CancelFrame)):
            await self.stop_playback()
        await self.push_frame(frame, direction)
        if isinstance(frame, StartFrame):
            self.ready_at = monotonic() + 2
            self.loop_task = self.create_task(self.drain())

    async def stop_playback(self):
        self.pending.clear()
        self.context_updates.clear()
        if self.loop_task:
            await self.cancel_task(self.loop_task)
            self.loop_task = None

    async def cleanup(self):
        await self.stop_playback()
        await super().cleanup()
