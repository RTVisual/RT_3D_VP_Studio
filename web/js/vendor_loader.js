/**
 * Vendor loader for RT 3D VP Studio: three.js as ES modules (docs/THREEJS_UPGRADE.md).
 *
 * The builds live in vendor_modules/<build>/ (outside web/, because ComfyUI auto-imports every script under web/) and are served
 * from /rt_3d_vp/vendor/ by both hosts — fully offline, pinned by npm integrity + per-file sha256
 * (download_vendor.py restores missing or modified files). The module namespace is copied into a writable global
 * THREE (the editor is written against a global), the loaders/controls are attached to it, and the r128 look
 * compatibility profile (three_compat.js) is applied.
 */

(function (root, factory) {
    if (typeof define === "function" && define.amd) {
        define([], factory);
    } else if (typeof module === "object" && module.exports) {
        module.exports = factory();
    } else {
        root.VendorLoader = factory();
    }
}(typeof self !== "undefined" ? self : this, function () {

    // -----------------------------------------------------------------------------------------------------------
    // Build choice (U4): r187.0 is the default; r186.1 stays available as a fallback for one release:
    // ?three=r186, localStorage "rt_vp_three" = "r186", or window.RT_VP_THREE = "r186".
    // The r128 UMD build was removed in U4 — asking for it loads the default build (with a warning).
    const DEFAULT_THREE = "r187";
    const MODERN_BUILDS = {
        r187: { dir: "/rt_3d_vp/vendor/three-r187.0", label: "r187.0" },
        r186: { dir: "/rt_3d_vp/vendor/three-r186.1", label: "r186.1" },
        // 0.8.7: three.js dev build (188dev; commit 4d1bdeb since 0.9.1, was f517b2b), opt-in per project (render_profile.three = "r188dev")
        // "@<commit>/": the files are served as immutable, so a new pin needs new URLs (server_core.py drops the segment)
        // 0.9.2 ".2": until then a machine whose files were still of the old pin served them under the new pin's URLs,
        // and browsers keep those for a year ("does not provide an export named 'evaluateGridIrradiance'")
        r188dev: { dir: "/rt_3d_vp/vendor/@4d1bdeb.2/three-r188dev", label: "r188dev" }
    };

    function resolveThreeVersion() {
        let v = null;
        try { v = new URLSearchParams(window.location.search).get("three"); } catch (e) {}
        if (!v) { try { v = window.localStorage && window.localStorage.getItem("rt_vp_three"); } catch (e) {} }
        if (!v && window.RT_VP_THREE) v = window.RT_VP_THREE;
        v = String(v || DEFAULT_THREE).trim().toLowerCase().replace(/^three-?/, "");
        if (v === "r128" || v === "128" || v === "0.128.0") {
            console.warn("[RT 3D VP Studio] three.js r128 was removed (docs/THREEJS_UPGRADE.md, U4); using " + DEFAULT_THREE);
            return DEFAULT_THREE;
        }
        if (v === "r186" || v === "186" || v.startsWith("r186.") || v === "0.186.1") return "r186";
        if (v === "r187" || v === "187" || v.startsWith("r187.") || v === "0.187.0") return "r187";
        if (v === "r188dev" || v === "188dev") return "r188dev";
        return DEFAULT_THREE;
    }

    // 0.8.7: renderer of the page (render_profile.renderer of the project / render job): webgl (default) | webgpu.
    // webgpu maps "three" to three.webgpu.js (as three.js' own WebGPU examples do), so standard TSL code runs as-is.
    function resolveRenderer() {
        let r = null;
        try { r = new URLSearchParams(window.location.search).get("renderer"); } catch (e) {}
        return String(r || "").toLowerCase() === "webgpu" ? "webgpu" : "webgl";
    }

    // The import map must exist before the page's first module load, so it is inserted while this classic script
    // runs in <head> — and only on the studio page itself (never inside ComfyUI's page, where this file is also
    // imported as a module and document.currentScript is null).
    (function installImportMap() {
        try {
            const key = resolveThreeVersion();
            const build = MODERN_BUILDS[key];
            const onStudioPage = !!document.currentScript && /\/(index|studio)\.html$|\/RT_3D_VP_Studio\//i.test(window.location.pathname);
            if (!build || !onStudioPage || document.querySelector('script[type="importmap"][data-rt-three]')) return;
            const map = document.createElement("script");
            map.type = "importmap";
            map.setAttribute("data-rt-three", build.label);
            map.textContent = JSON.stringify({
                imports: { "three": build.dir + (resolveRenderer() === "webgpu" ? "/build/three.webgpu.js" : "/build/three.module.js"),
                           // 0.8.7: standard three.js imports work in both renderers (node materials need the WebGPU renderer)
                           "three/webgpu": build.dir + "/build/three.webgpu.js", "three/tsl": build.dir + "/build/three.tsl.js",
                           "three/addons/": build.dir + "/examples/jsm/",
                           // U5b path tracing (imported on demand by render_quality.js; needs three >= r187)
                           "three/examples/jsm/": build.dir + "/examples/jsm/",
                           "three-mesh-bvh": "/rt_3d_vp/vendor/three-mesh-bvh-0.9.18/src/index.js",
                           // 0.8.7: WebGPU BVH (compute ray casts), as three.js WebGPU code imports it
                           "three-mesh-bvh/webgpu": "/rt_3d_vp/vendor/three-mesh-bvh-0.9.18/src/webgpu/index.js",
                           "three-gpu-pathtracer": "/rt_3d_vp/vendor/three-gpu-pathtracer-0.0.28/src/index.js",
                           // 0.8.3: the post chain (quality.post), imported on demand by post_chain.js
                           "postprocessing": "/rt_3d_vp/vendor/postprocessing-6.39.6/build/index.js",
                           // 0.8.5: N8AO ambient occlusion (render_fx.js) and three.quarks particles (particles.js)
                           "n8ao": "/rt_3d_vp/vendor/n8ao-2.1.0/dist/N8AO.js",
                           // 0.8.9: Gaussian splats (splat_backends.js): Spark on WebGL2, Radix on WebGPU
                           "@sparkjsdev/spark": "/rt_3d_vp/vendor/spark-2.4.0/dist/spark.module.js",
                           "@sparkjsdev/radix": "/rt_3d_vp/vendor/radix-86e8b40/radix.module.js",
                           "three.quarks": "/rt_3d_vp/vendor/three.quarks-0.18.0/dist/three.quarks.esm.js",
                           "quarks.core": "/rt_3d_vp/vendor/quarks.core-0.18.0/dist/quarks.core.esm.js" }
            });
            document.currentScript.after(map);
        } catch (e) {}
    })();

    async function loadModernThree(key, onProgress) {
        const build = MODERN_BUILDS[key];
        if (!document.querySelector('script[type="importmap"][data-rt-three]')) {
            throw new Error("three.js " + build.label + " needs the import map (open the studio page with ?three=" + key + ")");
        }
        if (onProgress) onProgress("正在装载 Three.js " + build.label + "（ES 模块）...");
        const renderer = resolveRenderer();
        window.RT_VP_RENDERER = renderer;
        // webgpu: "three" is three.webgpu.js; the WebGL build is merged in too (both share build/three.core.js, so every
        // class is the same object) — editor code that still names WebGL-only symbols keeps loading
        const ns = renderer === "webgpu"
            ? Object.assign({}, await import(build.dir + "/build/three.module.js"), await import("three"))
            : await import("three");
        const mods = await Promise.all([
            // patched copy (download_vendor.THREE_MODULE_PATCHES): restores r128's FBX orthographic cameras
            import("three/addons/loaders/FBXLoader.rtvp.js"),
            import("three/addons/loaders/GLTFLoader.js"),
            import("three/addons/loaders/OBJLoader.js"),
            import("three/addons/controls/OrbitControls.js"),
            import("three/addons/controls/TransformControls.js"),
            import("three/addons/libs/fflate.module.js")
        ]);
        // module namespaces are frozen; the app (and legacy code) expects a plain, extensible global THREE
        const T = Object.assign({}, ns);
        T.FBXLoader = mods[0].FBXLoader;
        T.GLTFLoader = mods[1].GLTFLoader;
        T.OBJLoader = mods[2].OBJLoader;
        T.OrbitControls = mods[3].OrbitControls;
        T.TransformControls = mods[4].TransformControls;
        T.__rtThreeBuild = build.label;
        if (!window.fflate) window.fflate = Object.assign({}, mods[5]);
        // U1: r128 look compatibility profile (colour management, legacy lights, bounding boxes, removed APIs).
        // ?three_compat=0 shows the raw three.js behaviour for diagnosis.
        let compatOff = false;
        try { compatOff = new URLSearchParams(window.location.search).get("three_compat") === "0"; } catch (e) {}
        // 0.8.3: lighting profile of the page (render_profile.lighting of the project / render job): legacy | physical
        // 0.8.7: | standard = stock three.js (colour management on, sRGB output, physical lights); WebGPU is always standard
        let lighting = "legacy";
        try { lighting = new URLSearchParams(window.location.search).get("lighting") || window.RT_VP_LIGHTING || "legacy"; } catch (e) {}
        lighting = String(lighting).toLowerCase();
        lighting = (renderer === "webgpu" || lighting === "standard") ? "standard" : (lighting === "physical" ? "physical" : "legacy");
        window.RT_VP_LIGHTING_PROFILE = lighting;
        if (!compatOff) {
            const { applyThreeCompat } = await import("/extensions/RT_3D_VP_Studio/js/three_compat.js?v=0.9.1&r=2");
            const rep = applyThreeCompat(T, { physical: lighting !== "legacy", standard: lighting === "standard" });
            if (rep.problems.length) console.error("[RT 3D VP Studio] three compat problems:", rep.problems);
        } else {
            T.__rtCompat = { profile: "none", applied: [], problems: [] };
        }
        window.RT_VP_THREE_COMPAT = T.__rtCompat;
        // 0.8.8: compressed glTF (Draco geometry, Meshopt, KTX2 textures). The decoders ship in the vendor set (r187 /
        // r188dev manifests); a set without them (r186.1) just keeps the plain loader. KTX2 needs a ready renderer:
        // scene_manager sets T.__rtRenderer once its renderer is initialised.
        try {
            const [{ DRACOLoader }, { KTX2Loader }, { MeshoptDecoder }] = await Promise.all([
                import("three/addons/loaders/DRACOLoader.js"),
                import("three/addons/loaders/KTX2Loader.js"),
                import("three/addons/libs/meshopt_decoder.module.js")
            ]);
            const draco = new DRACOLoader().setDecoderPath(build.dir + "/examples/jsm/libs/draco/gltf/");
            const ktx2 = new KTX2Loader().setTranscoderPath(build.dir + "/examples/jsm/libs/basis/");
            let ktx2Ready = false;
            const BaseGLTF = T.GLTFLoader;
            T.GLTFLoader = class GLTFLoader extends BaseGLTF {
                constructor(manager) {
                    super(manager);
                    this.setDRACOLoader(draco).setMeshoptDecoder(MeshoptDecoder);
                    if (T.__rtRenderer) {
                        try { if (!ktx2Ready) { ktx2.detectSupport(T.__rtRenderer); ktx2Ready = true; } this.setKTX2Loader(ktx2); } catch (e) { /* no KTX2 */ }
                    }
                }
            };
        } catch (e) {
            console.warn("[RT 3D VP Studio] compressed glTF decoders not available in three " + build.label + ":", e.message || e);
        }
        window.THREE = T;
        window.RT_VP_THREE_BUILD = build.label;
        console.info("[RT 3D VP Studio] three.js " + build.label + " (REVISION " + T.REVISION + ") loaded as ES modules");
        return T;
    }

    let loadingPromise = null;

    async function loadAllDependencies(onProgress) {
        if (loadingPromise) return loadingPromise;

        loadingPromise = (async () => {
            const T = await loadModernThree(resolveThreeVersion(), onProgress);
            if (onProgress) onProgress("3D 渲染引擎就绪");
            return T;
        })();
        loadingPromise.catch(() => { loadingPromise = null; });  // allow a retry after a failed load

        return loadingPromise;
    }

    return {
        loadAllDependencies: loadAllDependencies,
        resolveThreeVersion: resolveThreeVersion,
        BUILDS: MODERN_BUILDS,
        DEFAULT_THREE: DEFAULT_THREE
    };
}));
