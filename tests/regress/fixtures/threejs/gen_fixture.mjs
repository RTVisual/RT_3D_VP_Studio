import * as THREE from '../../../../vendor_modules/three-r187.0/build/three.module.js';
import fs from 'node:fs';
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x203040);
scene.fog = new THREE.Fog(0x203040, 10, 60);
const floor = new THREE.Mesh(new THREE.PlaneGeometry(20, 20), new THREE.MeshStandardMaterial({ color: 0x557755 }));
floor.name = 'Floor'; floor.rotation.x = -Math.PI / 2; scene.add(floor);
const wood = new THREE.MeshStandardMaterial({ color: 0x8b5a2b, roughness: 0.7 });
const legGeo = new THREE.BoxGeometry(0.1, 0.7, 0.1);
const table = new THREE.Group(); table.name = 'Table'; table.userData.prompt = 'a wooden table';
const top = new THREE.Mesh(new THREE.BoxGeometry(1.6, 0.08, 0.9), wood); top.position.y = 0.74; top.name = 'Top'; table.add(top);
for (const [x, z] of [[-0.7, -0.38], [0.7, -0.38], [-0.7, 0.38], [0.7, 0.38]]) { const l = new THREE.Mesh(legGeo, wood); l.position.set(x, 0.35, z); table.add(l); }
table.position.set(2, 0, -1); table.rotation.y = THREE.MathUtils.degToRad(30); scene.add(table);
const crate = new THREE.Mesh(new THREE.BoxGeometry(0.6, 0.6, 0.6), new THREE.MeshStandardMaterial({ color: 0xffffff }));
crate.name = 'Crate'; crate.position.set(-1.5, 0.3, 0.5); crate.rotation.set(0.2, 0.7, 0.1); crate.scale.set(1, 1.5, 1); scene.add(crate);
const lamp = new THREE.Group(); lamp.name = 'StreetLamp'; lamp.position.set(-3, 0, -2);
const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, 3), new THREE.MeshStandardMaterial({ color: 0x333333 })); pole.position.y = 1.5; lamp.add(pole);
const bulb = new THREE.PointLight(0xffcc88, 15, 0, 2); bulb.name = 'LampBulb'; bulb.position.y = 3.1; lamp.add(bulb); scene.add(lamp);
const empty = new THREE.Object3D(); empty.name = 'EmptyMarker'; scene.add(empty);
const sun = new THREE.DirectionalLight(0xfff4e0, 3); sun.name = 'Sun'; sun.position.set(5, 10, 5); sun.castShadow = true; scene.add(sun);
const tgt = new THREE.Object3D(); tgt.name = 'KeyTarget'; tgt.position.set(2, 0.8, -1); scene.add(tgt);
const key = new THREE.SpotLight(0xffffff, 50, 0, Math.PI / 6, 0.4, 2); key.name = 'KeySpot'; key.position.set(-1, 4, 2); key.target = tgt; scene.add(key);
scene.add(Object.assign(new THREE.AmbientLight(0x404060, 0.6), { name: 'Amb' }));
scene.add(Object.assign(new THREE.HemisphereLight(0x88aaff, 0x443322, 1.0), { name: 'Hemi' }));
const cam = new THREE.PerspectiveCamera(40, 16 / 9, 0.1, 200); cam.name = 'CamMain'; cam.position.set(5, 3, 6); cam.lookAt(0, 1, 0); scene.add(cam);
const cam2 = new THREE.PerspectiveCamera(50, 16 / 9, 0.1, 100); cam2.name = 'CamDutch'; cam2.position.set(-4, 1.6, 4); cam2.lookAt(2, 0.8, -1); cam2.rotateZ(THREE.MathUtils.degToRad(15)); cam2.zoom = 2; scene.add(cam2);
scene.updateMatrixWorld(true);
const json = scene.toJSON();
// external texture on the crate (as the three.js editor writes when textures are not embedded)
const imgUuid = 'aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb', texUuid = 'cccccccc-1111-4222-8333-dddddddddddd';
json.images = [{ uuid: imgUuid, url: 'tex/checker.png' }];
json.textures = [{ uuid: texUuid, name: 'checker', image: imgUuid, mapping: 300, repeat: [2, 2], offset: [0, 0], center: [0, 0], rotation: 0, wrap: [1000, 1000], format: 1023, type: 1009, colorSpace: 'srgb', minFilter: 1008, magFilter: 1006, anisotropy: 1, flipY: true, generateMipmaps: true, premultiplyAlpha: false, unpackAlignment: 4 }];
const crateMat = json.materials.find(m => m.uuid === crate.material.uuid); crateMat.map = texUuid;
fs.writeFileSync('demo_scene.json', JSON.stringify(json));
const app = { metadata: { type: 'App' }, project: { title: 'demo_app', shadows: true }, camera: cam.toJSON(), scene: json, scripts: { x: [{ name: 's', source: 'console.log(1)' }] } };
fs.writeFileSync('demo_app.json', JSON.stringify(app));
// expected world boxes of the top-level renderables
const exp = {};
for (const o of [floor, table, crate, lamp]) { const b = new THREE.Box3().setFromObject(o); exp[o.name] = [b.min.toArray(), b.max.toArray()]; }
const dir = new THREE.Vector3(); cam.getWorldDirection(dir); exp.__CamMain = { pos: cam.position.toArray(), dir: dir.toArray(), fov: cam.fov };
cam2.getWorldDirection(dir); exp.__CamDutch = { pos: cam2.position.toArray(), dir: dir.toArray(), fov_eff: THREE.MathUtils.radToDeg(2 * Math.atan(Math.tan(THREE.MathUtils.degToRad(50) / 2) / 2)), up: new THREE.Vector3(0,1,0).applyQuaternion(cam2.quaternion).toArray() };
fs.writeFileSync('expected.json', JSON.stringify(exp, null, 1));
console.log('ok', fs.statSync('demo_scene.json').size);
