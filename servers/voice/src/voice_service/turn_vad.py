"""Detect a pause with Silero and check the acoustic endpoint before closing ASR."""
import logging

from pipecat.audio.vad.silero import SileroVADAnalyzer
from pipecat.audio.vad.vad_analyzer import VADParams, VADState

log = logging.getLogger(__name__)


class TurnVAD(SileroVADAnalyzer):
    def __init__(self):
        super().__init__(params=VADParams(start_secs=0.15, stop_secs=0.4))
        self.active = False
        self.remaining = None
        self.turn = None
        try:
            from pipecat.audio.turn.smart_turn.local_smart_turn_v3 import LocalSmartTurnAnalyzerV3
            self.turn = LocalSmartTurnAnalyzerV3()
            self.turn.update_vad_start_secs(self.params.start_secs)
        except Exception as error:
            log.warning("turn_model_unavailable type=%s", type(error).__name__)

    def set_sample_rate(self, sample_rate):
        super().set_sample_rate(sample_rate)
        if self.turn:
            self.turn.set_sample_rate(sample_rate)

    async def analyze_audio(self, buffer):
        state = await super().analyze_audio(buffer)
        if state == VADState.SPEAKING:
            self.active = True
            self.remaining = None
        if self.turn and self.remaining is None:
            self.turn.append_audio(buffer, state == VADState.SPEAKING)
        if not self.active:
            return state
        if state != VADState.QUIET:
            # Do not close a pending turn during the onset of resumed speech.
            return VADState.SPEAKING
        if self.remaining is None:
            # Keep one ASR segment across thinking pauses. Smart Turn can be
            # confident mid-sentence, and VAD needs time to detect resumed speech.
            total = 3.0
            if self.turn:
                try:
                    _, metrics = await self.turn.analyze_end_of_turn()
                    if metrics and metrics.probability >= 0.85:
                        total = 2.8
                except Exception as error:
                    log.warning("turn_inference_failed type=%s", type(error).__name__)
                finally:
                    self.turn.clear()
            self.remaining = int((total - self.params.stop_secs) * self.sample_rate * 2)
        else:
            self.remaining -= len(buffer)
        if self.remaining > 0:
            return VADState.SPEAKING
        self.active = False
        self.remaining = None
        return VADState.QUIET

    async def cleanup(self):
        if self.turn:
            await self.turn.cleanup()
        await super().cleanup()
