"use client";

import { useEffect, useRef } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { toCreasedNormals } from "three/addons/utils/BufferGeometryUtils.js";
import type { ModelResult, PartId } from "@/lib/model";

interface Props {
  model: ModelResult;
  colors: Record<PartId, string>;
}

export default function Preview3D({ model, colors }: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const sceneRef = useRef<{
    scene: THREE.Scene;
    camera: THREE.PerspectiveCamera;
    controls: OrbitControls;
    group: THREE.Group;
    materials: Map<PartId, THREE.MeshStandardMaterial>;
  } | null>(null);

  // renderer + scene, once
  useEffect(() => {
    const host = hostRef.current!;
    const renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setClearColor(0xeef1f5);
    host.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(35, 1, 1, 5000);
    camera.up.set(0, 0, 1);
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.maxPolarAngle = Math.PI * 0.49;

    scene.add(new THREE.HemisphereLight(0xffffff, 0x8899aa, 1.6));
    const sun = new THREE.DirectionalLight(0xffffff, 2.2);
    sun.position.set(-1, 1.5, 2);
    scene.add(sun);
    const group = new THREE.Group();
    scene.add(group);
    sceneRef.current = { scene, camera, controls, group, materials: new Map() };

    const resize = () => {
      const { clientWidth: w, clientHeight: h } = host;
      renderer.setSize(w, h);
      camera.aspect = w / Math.max(h, 1);
      camera.updateProjectionMatrix();
    };
    const ro = new ResizeObserver(resize);
    ro.observe(host);
    resize();

    let raf = 0;
    const loop = () => {
      controls.update();
      renderer.render(scene, camera);
      raf = requestAnimationFrame(loop);
    };
    loop();
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      controls.dispose();
      renderer.dispose();
      host.removeChild(renderer.domElement);
      sceneRef.current = null;
    };
  }, []);

  // meshes, whenever the model changes
  useEffect(() => {
    const ctx = sceneRef.current;
    if (!ctx) return;
    const { group, camera, controls, materials } = ctx;
    for (const child of [...group.children]) {
      (child as THREE.Mesh).geometry.dispose();
      group.remove(child);
    }
    materials.forEach((m) => m.dispose());
    materials.clear();
    for (const part of model.parts) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.BufferAttribute(part.mesh.positions, 3));
      geo.setIndex(new THREE.BufferAttribute(part.mesh.indices, 1));
      // smooth terrain, but sharp edges where walls meet roofs and the ground
      const shaded = toCreasedNormals(geo, Math.PI / 4);
      geo.dispose();
      const mat = new THREE.MeshStandardMaterial({ color: colors[part.id], roughness: 0.85, metalness: 0 });
      materials.set(part.id, mat);
      group.add(new THREE.Mesh(shaded, mat));
    }
    const { widthMm: w, heightMm: h } = model.grid;
    group.position.set(-w / 2, -h / 2, 0);
    const r = Math.hypot(w, h, model.maxZ);
    camera.position.set(-r * 0.15, -r * 1.05, r * 0.75);
    camera.near = r / 100;
    camera.far = r * 20;
    camera.updateProjectionMatrix();
    controls.target.set(0, 0, model.maxZ * 0.3);
    controls.update();
    // colours are applied by the effect below; this one only rebuilds geometry
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [model]);

  useEffect(() => {
    sceneRef.current?.materials.forEach((m, id) => m.color.set(colors[id]));
  }, [colors, model]);

  return <div ref={hostRef} className="h-full w-full" />;
}
