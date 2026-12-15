"""RT 3D VP generation layer (M3, docs/GENERATION.md): shot tasks -> mock / hosted (OpenAI-compatible, Agnes) /
local ComfyUI engine, with upload-consent and budget gates, content-hash cache and provenance records."""
from .runner import GateError, list_models, plan, run, task_from_render  # noqa: F401
from .task import SCHEMA, TaskError, normalize_task  # noqa: F401
