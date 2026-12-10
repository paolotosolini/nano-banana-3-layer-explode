import * as THREE from "three";
import { Line2 } from "three/examples/jsm/lines/Line2.js";
import { LineGeometry } from "three/examples/jsm/lines/LineGeometry.js";
import { LineMaterial } from "three/examples/jsm/lines/LineMaterial.js";

/** Rounded rectangle centered on the origin, as a THREE.Shape. */
export function roundedRect(w: number, h: number, r: number): THREE.Shape {
  const x = -w / 2, y = -h / 2;
  const s = new THREE.Shape();
  s.moveTo(x + r, y);
  s.lineTo(x + w - r, y);
  s.quadraticCurveTo(x + w, y, x + w, y + r);
  s.lineTo(x + w, y + h - r);
  s.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  s.lineTo(x + r, y + h);
  s.quadraticCurveTo(x, y + h, x, y + h - r);
  s.lineTo(x, y + r);
  s.quadraticCurveTo(x, y, x + r, y);
  return s;
}

/** A plane with rounded corners whose UVs span the full image (ShapeGeometry's UVs are raw xy). */
export function roundedPlane(w: number, h: number, r: number): THREE.BufferGeometry {
  const g = new THREE.ShapeGeometry(roundedRect(w, h, r), 8);
  const pos = g.attributes.position as THREE.BufferAttribute;
  const uv = g.attributes.uv as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i++) uv.setXY(i, pos.getX(i) / w + 0.5, pos.getY(i) / h + 0.5);
  uv.needsUpdate = true;
  return g;
}

/** Thin, screen-space-width white outline around a rounded frame. */
export function frameOutline(w: number, h: number, r: number, dashed: boolean): Line2 {
  const pts = roundedRect(w, h, r).getPoints(10);
  const positions: number[] = [];
  for (const p of pts) positions.push(p.x, p.y, 0);
  positions.push(pts[0].x, pts[0].y, 0); // close the loop
  const geometry = new LineGeometry();
  geometry.setPositions(positions);
  const material = new LineMaterial({
    color: 0xffffff,
    linewidth: 1.4, // pixels
    transparent: true,
    depthWrite: false,
    dashed,
    dashSize: h * 0.025,
    gapSize: h * 0.018,
  });
  const line = new Line2(geometry, material);
  line.computeLineDistances();
  return line;
}
