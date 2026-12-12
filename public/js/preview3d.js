// 3D preview: the baseplate with every bin at its real size and height.
// Loaded on demand the first time the 3D view is opened (Three.js is ~2 MB).
// One scene unit is 1 mm; x runs across, z from back to front, y is up.

import * as THREE from 'three';
import { OrbitControls } from '../vendor/three/OrbitControls.js';
import {
  PITCH_MM as P, BIN_GAP_MM as GAP, HEIGHT_UNIT_MM, isTooTall, tabSpan,
} from './core/geometry.js';

const PLATE_THICKNESS = 5;
const WALL = 1.6;
const CORNER = 3.75;
const TAB_DEPTH = 12; // how far a label tab reaches into the bin
const TAB_THICKNESS = 1.6;
const DANGER = 0xe5484d;
const SEAM = 0xff3d8b;

function roundedRect(path, w, d, r) {
  const x = -w / 2;
  const y = -d / 2;
  path.moveTo(x + r, y);
  path.lineTo(x + w - r, y);
  path.quadraticCurveTo(x + w, y, x + w, y + r);
  path.lineTo(x + w, y + d - r);
  path.quadraticCurveTo(x + w, y + d, x + w - r, y + d);
  path.lineTo(x + r, y + d);
  path.quadraticCurveTo(x, y + d, x, y + d - r);
  path.lineTo(x, y + r);
  path.quadraticCurveTo(x, y, x + r, y);
  return path;
}

/** Extrude a flat shape upwards (shapes are drawn in x/y, the scene is y-up). */
function extrudeUp(shape, height) {
  const geometry = new THREE.ExtrudeGeometry(shape, { depth: height, bevelEnabled: false, curveSegments: 5 });
  geometry.rotateX(-Math.PI / 2);
  return geometry;
}

/** A hollow bin: a solid floor with a rounded wall on top. */
function binMeshes(width, depth, height, material) {
  const floorHeight = Math.min(HEIGHT_UNIT_MM, Math.max(1.5, height - 2));
  const meshes = [new THREE.Mesh(extrudeUp(roundedRect(new THREE.Shape(), width, depth, CORNER), floorHeight), material)];
  const wallHeight = height - floorHeight;
  if (wallHeight > 0.5 && width > 2 * WALL + 2 && depth > 2 * WALL + 2) {
    const ring = roundedRect(new THREE.Shape(), width, depth, CORNER);
    ring.holes.push(roundedRect(new THREE.Path(), width - 2 * WALL, depth - 2 * WALL, CORNER - WALL));
    const wall = new THREE.Mesh(extrudeUp(ring, wallHeight), material);
    wall.position.y = floorHeight;
    meshes.push(wall);
  }
  return meshes;
}

/** A wireframe box standing on the baseplate, used to mark a bin. */
function boxOutline(width, height, depth, color) {
  const box = new THREE.LineSegments(
    new THREE.EdgesGeometry(new THREE.BoxGeometry(width, height, depth)),
    new THREE.LineBasicMaterial({ color }),
  );
  box.position.y = height / 2;
  return box;
}

export class Preview3D {
  constructor(container, { onSelect }) {
    this.container = container;
    this.onSelect = onSelect;
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    container.append(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(35, 1, 5, 50000);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.maxPolarAngle = Math.PI / 2 - 0.03; // stay above the baseplate
    this.controls.addEventListener('change', () => this.requestRender());

    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x8a8a99, 1.3));
    const sun = new THREE.DirectionalLight(0xffffff, 2.0);
    sun.position.set(-0.6, 1.4, 0.9);
    this.scene.add(sun);

    this.content = new THREE.Group();
    this.scene.add(this.content);
    this.pickable = [];
    this.framedFor = null;
    this.shown = {};
    this.pending = false;

    // A click (not a drag) selects the bin under the pointer.
    let down = null;
    const canvas = this.renderer.domElement;
    canvas.addEventListener('pointerdown', (event) => {
      down = { x: event.clientX, y: event.clientY };
    });
    canvas.addEventListener('pointerup', (event) => {
      if (!down || Math.hypot(event.clientX - down.x, event.clientY - down.y) > 5) return;
      const box = canvas.getBoundingClientRect();
      const point = new THREE.Vector2(
        ((event.clientX - box.left) / box.width) * 2 - 1,
        -((event.clientY - box.top) / box.height) * 2 + 1,
      );
      const ray = new THREE.Raycaster();
      ray.setFromCamera(point, this.camera);
      const hit = ray.intersectObjects(this.pickable, false)[0];
      this.onSelect(hit ? hit.object.userData.binId : null);
    });

    new ResizeObserver(() => this.resize()).observe(container);
    this.resize();
  }

  resize() {
    const width = this.container.clientWidth;
    const height = this.container.clientHeight;
    if (!width || !height) return;
    this.renderer.setSize(width, height);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.requestRender();
  }

  requestRender() {
    if (this.pending) return;
    this.pending = true;
    requestAnimationFrame(() => {
      this.pending = false;
      this.renderer.render(this.scene, this.camera);
    });
  }

  /** Point the camera at the whole grid: from the front, above, slightly to one side. */
  frame(grid) {
    // Far enough back that a sphere around the grid fits the narrower field of view.
    const radius = Math.hypot(grid.width, grid.depth) * P / 2;
    const vertical = THREE.MathUtils.degToRad(this.camera.fov);
    const horizontal = 2 * Math.atan(Math.tan(vertical / 2) * this.camera.aspect);
    const distance = (radius / Math.sin(Math.min(vertical, horizontal) / 2)) * 0.92;
    this.controls.target.set(0, 0, 0);
    this.camera.position.copy(new THREE.Vector3(0.22, 0.72, 0.82).normalize().multiplyScalar(distance));
    this.controls.minDistance = 60;
    this.controls.maxDistance = distance * 4;
    this.controls.update();
  }

  /** Rebuild the scene when the grid, bins, selection or overlays changed. */
  update({ grid, bins, selectedId, showBaseplates }) {
    const last = this.shown;
    if (last.grid === grid && last.bins === bins && last.selectedId === selectedId && last.showBaseplates === showBaseplates) return;
    this.shown = { grid, bins, selectedId, showBaseplates };

    this.content.traverse((object) => {
      object.geometry?.dispose();
      object.material?.dispose();
    });
    this.content.clear();
    this.pickable = [];

    const width = grid.width * P;
    const depth = grid.depth * P;
    const dark = window.matchMedia('(prefers-color-scheme: dark)').matches;

    // Baseplate slab with a line for every cell boundary.
    const slab = new THREE.Mesh(
      new THREE.BoxGeometry(width, PLATE_THICKNESS, depth),
      new THREE.MeshStandardMaterial({ color: dark ? 0x3b414d : 0xc5cad5, roughness: 0.9 }),
    );
    slab.position.y = -PLATE_THICKNESS / 2;
    this.content.add(slab);

    const lines = [];
    for (let c = 0; c <= grid.width; c++) lines.push(c * P - width / 2, 0.1, -depth / 2, c * P - width / 2, 0.1, depth / 2);
    for (let r = 0; r <= grid.depth; r++) lines.push(-width / 2, 0.1, r * P - depth / 2, width / 2, 0.1, r * P - depth / 2);
    const cellLines = new THREE.BufferGeometry();
    cellLines.setAttribute('position', new THREE.Float32BufferAttribute(lines, 3));
    this.content.add(new THREE.LineSegments(cellLines, new THREE.LineBasicMaterial({ color: dark ? 0x5a6270 : 0x9aa1ae })));

    // Baseplate seams as thin raised strips, so they read from any angle.
    if (showBaseplates) {
      const seamMaterial = new THREE.MeshBasicMaterial({ color: SEAM });
      for (const piece of grid.baseplates || []) {
        const x0 = piece.x * P - width / 2;
        const z0 = piece.y * P - depth / 2;
        const w = piece.w * P;
        const d = piece.d * P;
        const strips = [
          [w, 1.4, x0 + w / 2, z0], [w, 1.4, x0 + w / 2, z0 + d],
          [1.4, d, x0, z0 + d / 2], [1.4, d, x0 + w, z0 + d / 2],
        ];
        for (const [sx, sz, cx, cz] of strips) {
          const strip = new THREE.Mesh(new THREE.BoxGeometry(sx, 0.6, sz), seamMaterial);
          strip.position.set(cx, 0.3, cz);
          this.content.add(strip);
        }
      }
    }

    // Bins.
    for (const bin of bins) {
      const tooTall = isTooTall(grid, bin);
      const selected = bin.id === selectedId;
      const material = new THREE.MeshStandardMaterial({ color: bin.color, roughness: 0.65, metalness: 0.02 });
      if (selected) {
        material.emissive.set(bin.color); // brighter, same hue
        material.emissiveIntensity = 0.3;
      }
      const group = new THREE.Group();
      const size = [bin.w * P - GAP, bin.d * P - GAP, bin.h * HEIGHT_UNIT_MM];
      for (const mesh of binMeshes(size[0], size[1], size[2], material)) {
        mesh.userData.binId = bin.id;
        group.add(mesh);
        this.pickable.push(mesh);
      }
      // The label tab: a shelf at the top of its wall, one cell long.
      const span = tabSpan(bin);
      if (span && size[2] > HEIGHT_UNIT_MM + 2) {
        const acrossX = span.wall === 'back' || span.wall === 'front'; // the shelf runs along x
        const length = P - GAP - 2 * WALL - 0.4;
        const along = (span.start + 0.5 - span.along / 2) * P; // from the bin's centre, along the wall
        const side = span.wall === 'back' || span.wall === 'left' ? -1 : 1;
        const inward = side * ((acrossX ? size[1] : size[0]) / 2 - WALL - TAB_DEPTH / 2);
        const lighter = material.clone(); // a touch lighter, so the tab reads from above
        lighter.color.lerp(new THREE.Color(0xffffff), 0.35);
        const shelf = new THREE.Mesh(
          new THREE.BoxGeometry(acrossX ? length : TAB_DEPTH, TAB_THICKNESS, acrossX ? TAB_DEPTH : length),
          lighter,
        );
        shelf.position.set(acrossX ? along : inward, size[2] - TAB_THICKNESS / 2 - 0.3, acrossX ? inward : along);
        shelf.userData.binId = bin.id;
        group.add(shelf);
        this.pickable.push(shelf);
      }
      // Outline the selected bin, and in red any bin above the height limit.
      if (selected) group.add(boxOutline(size[0] + 2, size[2] + 1, size[1] + 2, dark ? 0xffffff : 0x1746c9));
      else if (tooTall) group.add(boxOutline(size[0] + 2, size[2] + 1, size[1] + 2, DANGER));
      group.position.set((bin.x + bin.w / 2) * P - width / 2, 0, (bin.y + bin.d / 2) * P - depth / 2);
      this.content.add(group);
    }

    // The height limit, as a red outline of the space bins may fill.
    if (grid.maxHeightU) {
      const limit = grid.maxHeightU * HEIGHT_UNIT_MM;
      const outline = new THREE.LineSegments(
        new THREE.EdgesGeometry(new THREE.BoxGeometry(width, limit, depth)),
        new THREE.LineBasicMaterial({ color: DANGER }),
      );
      outline.position.y = limit / 2;
      const lid = new THREE.Mesh(
        new THREE.PlaneGeometry(width, depth),
        new THREE.MeshBasicMaterial({ color: DANGER, transparent: true, opacity: 0.07, side: THREE.DoubleSide, depthWrite: false }),
      );
      lid.rotation.x = -Math.PI / 2;
      lid.position.y = limit;
      this.content.add(outline, lid);
    }

    const frameKey = `${grid.id}:${grid.width}x${grid.depth}`;
    if (this.framedFor !== frameKey) {
      this.framedFor = frameKey;
      this.frame(grid);
    }
    this.requestRender();
  }
}
