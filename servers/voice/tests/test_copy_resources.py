import ast
from pathlib import Path
import unittest



class VoiceResourcesTest(unittest.TestCase):
    def test_provider_failures_use_codes_without_dialogue_copy(self):
        root = Path(__file__).parents[1] / "src/voice_service"
        for source in root.rglob("*.py"):
            for node in ast.walk(ast.parse(source.read_text())):
                if isinstance(node, ast.Constant) and isinstance(node.value, str):
                    self.assertNotRegex(node.value, r"[\u3400-\u9fff]", f"{source.name}:{node.lineno}")
                if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "ErrorFrame":
                    self.assertRegex(ast.literal_eval(node.args[0]), r"^VOICE_[A-Z_]+$")
