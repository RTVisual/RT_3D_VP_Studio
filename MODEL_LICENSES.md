# Generation and Solver Model Licenses

RT 3D VP Studio does not include or distribute any model weights. It can call the models below, which you install
or access yourself. **Their licenses and service terms apply to you directly; neither the AGPL-3.0 nor any
commercial license or Small Creator License of RT 3D VP Studio grants any right to them.** Check each model card or
service terms before commercial use. This table is a summary, not legal advice; `rt_list_gen_models` shows the same
notes.

| Model id | Runs | License / terms (summary) | Commercial use |
|---|---|---|---|
| `comfyui:krea2-turbo` | local ComfyUI | Krea 2 community license, open weights | Above the license's size threshold needs a separate agreement with Krea |
| `comfyui:minimax-h3-flf2v` | local ComfyUI | MiniMax H3 open-weights license (no distillation) | Local use not permitted in the US, EU, UK and South Korea |
| `fal:flux-dev` | fal (hosted) | FLUX.1 [dev] weights: non-commercial license | Check fal's terms for commercial use of outputs |
| `fal:ltx-2.3` | fal (hosted) | LTX-2.3 (Lightricks), open weights; fal lists Apache-2.0 | Verify on the model card |
| `fal:minimax-h3` | fal (hosted) | MiniMax H3 open-weights license | See the license |
| `fal:wan-3.0` | fal (hosted) | Alibaba Wan 3.0 service terms | See the service terms |
| `fal:kling-o3` | fal (hosted) | Kling service terms (closed) | See the service terms |
| `fal:veo3.1-flf` | fal (hosted) | Google Veo service terms (closed) | See the service terms |
| `fal:seedance-2.0` | fal (hosted) | ByteDance Seedance service terms (closed) | See the service terms |
| `agnes:agnes-image-2.1-flash`, `agnes:agnes-video-2.5` | Agnes AI (hosted) | Agnes AI service terms | See the service terms |
| `openai:image` | configured service | Depends on the configured service | See that service's terms |
| VGGT (scene solver, `solver_vggt.py`) | local | `facebook/VGGT-1B`: non-commercial license | Use `facebook/VGGT-1B-Commercial` for commercial work |

Every generation result is saved with a `generation.json` that records the model, its license note and the inputs.
