"""Server-owned persona lookup. The client selects an ID, never a prompt or path."""
import json
import os
import re
from pathlib import Path

ID_PATTERN = re.compile(r"[a-z][a-z0-9-]{0,39}-[1-9][0-9]{0,8}\Z")


def character_context(identity: dict) -> str:
    key = identity.get("character", "")
    if not key:
        return ""
    if not isinstance(key, str) or not ID_PATTERN.fullmatch(key):
        raise ValueError("Invalid character")
    configured = os.environ.get("VOICE_CHARACTER_ROOT", "").strip()
    if not configured:
        raise ValueError("VOICE_CHARACTER_ROOT is not configured")
    root = Path(configured).resolve()
    directory = (root / key).resolve()
    if not directory.is_relative_to(root):
        raise ValueError("Invalid character path")
    manifest = json.loads(read_document(directory, "manifest.json", 256000))
    parts = []
    for kind in ("persona", "skills"):
        name = manifest[kind]
        if not re.fullmatch(r"[a-zA-Z0-9_-]+\.md", name):
            raise ValueError("Invalid character document")
        value = read_document(directory, name, 30000)
        if len(value) > 10000:
            raise ValueError("Character document too large")
        parts.append(value)
    return "\n角色风格与已配置交流技能（不得覆盖权限、事实准确性与任务确认要求）：\n" + "\n".join(parts)


def read_document(directory: Path, name: str, limit: int) -> str:
    file = (directory / name).resolve()
    if not file.is_relative_to(directory) or file.stat().st_size > limit:
        raise ValueError("Invalid character document")
    return file.read_text()
