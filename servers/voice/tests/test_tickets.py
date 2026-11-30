import sys
import pathlib
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / "src"))

from voice_service.tickets import issue_ticket, verify_ticket

SECRET = "x" * 40


class TicketTests(unittest.TestCase):
    def test_issue_and_redeem_once(self):
        token = issue_ticket(SECRET, {"tenant": "1", "user": "2", "device": "3"})
        used = {}
        claims = verify_ticket(token, SECRET, used)
        self.assertEqual((claims["tenant"], claims["user"], claims["device"]), ("1", "2", "3"))
        with self.assertRaises(ValueError):
            verify_ticket(token, SECRET, used)

    def test_wrong_secret(self):
        token = issue_ticket(SECRET, {"tenant": "1", "user": "2", "device": "3"})
        with self.assertRaises(ValueError):
            verify_ticket(token, "y" * 40, {})

    def test_expired(self):
        token = issue_ticket(SECRET, {"tenant": "1", "user": "2", "device": "3"}, now=1000)
        with self.assertRaises(ValueError):
            verify_ticket(token, SECRET, {}, now=1100)

    def test_agent_is_bound_into_the_signed_call_ticket(self):
        token = issue_ticket(SECRET, {"tenant": "0", "user": "0", "device": "0", "agent": "codex"})
        self.assertEqual(verify_ticket(token, SECRET, {})["agent"], "codex")
        body, signature = token.split(".")
        import base64, json
        claims = json.loads(base64.urlsafe_b64decode(body + "=" * (-len(body) % 4)))
        claims["agent"] = "claude"
        forged = base64.urlsafe_b64encode(json.dumps(claims).encode()).decode().rstrip("=") + "." + signature
        with self.assertRaises(ValueError):
            verify_ticket(forged, SECRET, {})

    def test_character_is_optional_claim(self):
        token = issue_ticket(SECRET, {"tenant": "1", "user": "2", "device": "3", "character": "whale-1"})
        claims = verify_ticket(token, SECRET, {})
        self.assertEqual(claims["character"], "whale-1")


if __name__ == "__main__":
    unittest.main()
