"""Silero detects speech boundaries. The turn strategy handles continuation."""
from pipecat.audio.vad.silero import SileroVADAnalyzer
from pipecat.audio.vad.vad_analyzer import VADParams


class TurnVAD(SileroVADAnalyzer):
    def __init__(self):
        super().__init__(params=VADParams(start_secs=0.15, stop_secs=0.3))
