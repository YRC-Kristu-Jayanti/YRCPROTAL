import React, { useEffect, useRef } from 'react';
import {
  ACESFilmicToneMapping,
  AdditiveBlending,
  AmbientLight,
  BufferAttribute,
  BufferGeometry,
  CanvasTexture,
  CatmullRomCurve3,
  Clock,
  Color,
  DirectionalLight,
  DoubleSide,
  ExtrudeGeometry,
  Group,
  Mesh,
  MeshBasicMaterial,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  Path,
  PerspectiveCamera,
  PointLight,
  Points,
  PointsMaterial,
  Scene,
  Shape,
  ShapeGeometry,
  SphereGeometry,
  TorusGeometry,
  TubeGeometry,
  Vector3,
  WebGLRenderer,
} from 'three';

export interface MaintenanceCanvas3DProps {
  reducedMotion: boolean;
  pulseSignal: number;
  onPulseTriggered?: () => void;
  onWebGLFailure: () => void;
}

function createHeartGeometry(): ExtrudeGeometry {
  const shape = new Shape();
  shape.moveTo(0, 0.36);
  shape.bezierCurveTo(0.08, 0.68, 0.56, 0.72, 0.64, 0.32);
  shape.bezierCurveTo(0.72, -0.06, 0.34, -0.42, 0, -0.74);
  shape.bezierCurveTo(-0.34, -0.42, -0.72, -0.06, -0.64, 0.32);
  shape.bezierCurveTo(-0.56, 0.72, -0.08, 0.68, 0, 0.36);

  const geo = new ExtrudeGeometry(shape, {
    depth: 0.24,
    bevelEnabled: true,
    bevelThickness: 0.08,
    bevelSize: 0.06,
    bevelSegments: 4,
    curveSegments: 24,
  });
  geo.center();
  return geo;
}

function createShieldPath(scale = 1): Path {
  const path = new Path();
  path.moveTo(0, 1.38 * scale);
  path.lineTo(1.12 * scale, 0.92 * scale);
  path.lineTo(1.12 * scale, -0.06 * scale);
  path.quadraticCurveTo(1.06 * scale, -0.96 * scale, 0, -1.46 * scale);
  path.quadraticCurveTo(-1.06 * scale, -0.96 * scale, -1.12 * scale, -0.06 * scale);
  path.lineTo(-1.12 * scale, 0.92 * scale);
  path.closePath();
  return path;
}

function createShieldFrameGeometry(): ExtrudeGeometry {
  const outer = new Shape(createShieldPath(1).getPoints(28));
  const innerHole = createShieldPath(0.84);
  // Reverse winding for inner cutout hole
  const holePoints = innerHole.getPoints(28).reverse();
  outer.holes.push(new Path(holePoints));

  const geo = new ExtrudeGeometry(outer, {
    depth: 0.14,
    bevelEnabled: true,
    bevelThickness: 0.035,
    bevelSize: 0.03,
    bevelSegments: 3,
    curveSegments: 20,
  });
  geo.center();
  return geo;
}

function createShieldCorePlane(): ShapeGeometry {
  const inner = new Shape(createShieldPath(0.85).getPoints(24));
  const geo = new ShapeGeometry(inner, 18);
  geo.center();
  return geo;
}

function createParticleTexture(): CanvasTexture | null {
  const canvas = document.createElement('canvas');
  canvas.width = 32;
  canvas.height = 32;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const grad = ctx.createRadialGradient(16, 16, 0, 16, 16, 16);
  grad.addColorStop(0, 'rgba(255, 255, 255, 1)');
  grad.addColorStop(0.35, 'rgba(255, 255, 255, 0.75)');
  grad.addColorStop(1, 'rgba(255, 255, 255, 0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 32, 32);
  const tex = new CanvasTexture(canvas);
  tex.needsUpdate = true;
  return tex;
}

export function MaintenanceCanvas3D({
  reducedMotion,
  pulseSignal,
  onPulseTriggered,
  onWebGLFailure,
}: MaintenanceCanvas3DProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const reducedMotionRef = useRef(reducedMotion);
  const pulseStateRef = useRef({ active: false, progress: 0 });
  const onFailureRef = useRef(onWebGLFailure);
  const onPulseRef = useRef(onPulseTriggered);

  reducedMotionRef.current = reducedMotion;
  onFailureRef.current = onWebGLFailure;
  onPulseRef.current = onPulseTriggered;

  useEffect(() => {
    if (pulseSignal > 0) {
      pulseStateRef.current = { active: true, progress: 0 };
    }
  }, [pulseSignal]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let renderer: WebGLRenderer;
    try {
      renderer = new WebGLRenderer({
        antialias: true,
        alpha: true,
        powerPreference: 'high-performance',
      });
    } catch {
      onFailureRef.current();
      return;
    }

    const handleContextLost = (event: Event) => {
      event.preventDefault();
      onFailureRef.current();
    };
    renderer.domElement.addEventListener('webglcontextlost', handleContextLost, false);

    const isCompactViewport = window.innerWidth < 768;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, isCompactViewport ? 1.5 : 1.75));
    renderer.toneMapping = ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.15;
    renderer.domElement.style.width = '100%';
    renderer.domElement.style.height = '100%';
    renderer.domElement.style.display = 'block';
    renderer.domElement.style.touchAction = 'none';
    container.appendChild(renderer.domElement);

    const scene = new Scene();
    const camera = new PerspectiveCamera(42, 1, 0.1, 50);

    const updateSize = () => {
      const width = Math.max(container.clientWidth, 1);
      const height = Math.max(container.clientHeight, 1);
      camera.aspect = width / height;
      const aspectFactor = width < 520 ? 7.2 : width < 900 ? 6.5 : 6.0;
      camera.position.z = aspectFactor;
      camera.updateProjectionMatrix();
      renderer.setSize(width, height, false);
    };
    updateSize();

    // Dramatic Cinematic Lighting
    const ambient = new AmbientLight(0x202230, 1.1);
    const keyLight = new DirectionalLight(0xfff1e6, 2.2);
    keyLight.position.set(3.2, 4.4, 5.2);

    const crimsonMain = new PointLight(0xe11d48, 8.5, 16, 1.8);
    crimsonMain.position.set(-2.6, 1.4, 3.2);

    const crimsonUnder = new PointLight(0xc8102e, 6.2, 14, 1.8);
    crimsonUnder.position.set(1.8, -2.5, 2.4);

    const goldRim = new PointLight(0xf59e0b, 5.0, 14, 1.7);
    goldRim.position.set(2.9, 2.6, -2.2);

    scene.add(ambient, keyLight, crimsonMain, crimsonUnder, goldRim);

    // Central Humanitarian Sculpture Group
    const sculptureGroup = new Group();
    scene.add(sculptureGroup);

    const disposables: Array<{ dispose: () => void }> = [];

    // 1. Metallic Heart Core
    const heartGeo = createHeartGeometry();
    const heartMat = new MeshPhysicalMaterial({
      color: 0xc8102e,
      emissive: 0x6b0718,
      emissiveIntensity: 0.7,
      metalness: 0.78,
      roughness: 0.22,
      clearcoat: 0.85,
      clearcoatRoughness: 0.16,
    });
    const heartMesh = new Mesh(heartGeo, heartMat);
    heartMesh.position.set(0, 0.04, 0.08);
    sculptureGroup.add(heartMesh);
    disposables.push(heartGeo, heartMat);

    // 2. Protective Brushed Titanium Outer Shield Frame
    const shieldFrameGeo = createShieldFrameGeometry();
    const shieldFrameMat = new MeshStandardMaterial({
      color: 0x1b1f2c,
      metalness: 0.9,
      roughness: 0.26,
    });
    const shieldFrameMesh = new Mesh(shieldFrameGeo, shieldFrameMat);
    sculptureGroup.add(shieldFrameMesh);
    disposables.push(shieldFrameGeo, shieldFrameMat);

    // Translucent dark obsidian-crimson shield backing
    const shieldPlaneGeo = createShieldCorePlane();
    const shieldPlaneMat = new MeshPhysicalMaterial({
      color: 0x180b12,
      emissive: 0x2a050d,
      emissiveIntensity: 0.35,
      metalness: 0.35,
      roughness: 0.3,
      transparent: true,
      opacity: 0.48,
      side: DoubleSide,
    });
    const shieldPlaneMesh = new Mesh(shieldPlaneGeo, shieldPlaneMat);
    shieldPlaneMesh.position.z = -0.04;
    sculptureGroup.add(shieldPlaneMesh);
    disposables.push(shieldPlaneGeo, shieldPlaneMat);

    // 3. Glowing Red Energy Lines tracing the shield contour
    const contourPoints = createShieldPath(0.92).getPoints(36).map((p) => new Vector3(p.x, p.y, 0.095));
    const energyCurve = new CatmullRomCurve3(contourPoints, true);
    const energyTubeGeo = new TubeGeometry(energyCurve, 72, 0.015, 8, true);
    const energyTubeMat = new MeshStandardMaterial({
      color: 0xe11d48,
      emissive: 0xe11d48,
      emissiveIntensity: 1.45,
      roughness: 0.25,
      metalness: 0.2,
    });
    const energyTubeMesh = new Mesh(energyTubeGeo, energyTubeMat);
    sculptureGroup.add(energyTubeMesh);
    disposables.push(energyTubeGeo, energyTubeMat);

    // Subtle gold inner edge highlight
    const goldEdgePoints = createShieldPath(1.03).getPoints(32).map((p) => new Vector3(p.x, p.y, 0.075));
    const goldCurve = new CatmullRomCurve3(goldEdgePoints, true);
    const goldTubeGeo = new TubeGeometry(goldCurve, 64, 0.009, 6, true);
    const goldTubeMat = new MeshStandardMaterial({
      color: 0xf59e0b,
      emissive: 0xf59e0b,
      emissiveIntensity: 0.75,
      metalness: 0.9,
      roughness: 0.2,
    });
    const goldTubeMesh = new Mesh(goldTubeGeo, goldTubeMat);
    sculptureGroup.add(goldTubeMesh);
    disposables.push(goldTubeGeo, goldTubeMat);

    // 4. Rotating Orbital Rings
    const outerRingGroup = new Group();
    const outerRingGeo = new TorusGeometry(2.15, 0.018, 12, 72);
    const outerRingMat = new MeshStandardMaterial({
      color: 0xf59e0b,
      emissive: 0x78350f,
      emissiveIntensity: 0.45,
      metalness: 0.88,
      roughness: 0.22,
    });
    const outerRingMesh = new Mesh(outerRingGeo, outerRingMat);
    outerRingGroup.add(outerRingMesh);
    disposables.push(outerRingGeo, outerRingMat);

    const nodeGeo = new SphereGeometry(0.055, 12, 12);
    const nodeMat = new MeshStandardMaterial({
      color: 0xfbbf24,
      emissive: 0xf59e0b,
      emissiveIntensity: 1.4,
    });
    disposables.push(nodeGeo, nodeMat);
    for (let i = 0; i < 3; i += 1) {
      const angle = (i * Math.PI * 2) / 3;
      const node = new Mesh(nodeGeo, nodeMat);
      node.position.set(Math.cos(angle) * 2.15, Math.sin(angle) * 2.15, 0);
      outerRingGroup.add(node);
    }
    outerRingGroup.rotation.set(Math.PI * 0.34, Math.PI * 0.16, 0);
    sculptureGroup.add(outerRingGroup);

    const innerRingGroup = new Group();
    const innerRingGeo = new TorusGeometry(1.78, 0.015, 10, 64);
    const innerRingMat = new MeshStandardMaterial({
      color: 0xe11d48,
      emissive: 0xe11d48,
      emissiveIntensity: 1.2,
      metalness: 0.6,
      roughness: 0.25,
    });
    const innerRingMesh = new Mesh(innerRingGeo, innerRingMat);
    innerRingGroup.add(innerRingMesh);
    innerRingGroup.rotation.set(-Math.PI * 0.28, -Math.PI * 0.22, 0);
    sculptureGroup.add(innerRingGroup);
    disposables.push(innerRingGeo, innerRingMat);

    // Click-triggered Energy Pulse Shockwave Ring
    const pulseGeo = new TorusGeometry(1, 0.032, 10, 56);
    const pulseMat = new MeshBasicMaterial({
      color: 0xfb7185,
      transparent: true,
      opacity: 0,
      blending: AdditiveBlending,
    });
    const pulseMesh = new Mesh(pulseGeo, pulseMat);
    pulseMesh.visible = false;
    sculptureGroup.add(pulseMesh);
    disposables.push(pulseGeo, pulseMat);

    // 5. Floating Atmospheric Particles
    const particleCount = isCompactViewport ? 110 : 210;
    const positions = new Float32Array(particleCount * 3);
    const colors = new Float32Array(particleCount * 3);
    const cCrimson = new Color(0xe11d48);
    const cGold = new Color(0xf59e0b);
    const cWhite = new Color(0xf4f4f5);

    for (let i = 0; i < particleCount; i += 1) {
      positions[i * 3] = (Math.random() - 0.5) * 9.5;
      positions[i * 3 + 1] = (Math.random() - 0.5) * 6.5;
      positions[i * 3 + 2] = (Math.random() - 0.5) * 5.0 - 0.5;
      const pick = i % 5 === 0 ? cGold : i % 2 === 0 ? cCrimson : cWhite;
      colors[i * 3] = pick.r;
      colors[i * 3 + 1] = pick.g;
      colors[i * 3 + 2] = pick.b;
    }

    const particlesGeo = new BufferGeometry();
    particlesGeo.setAttribute('position', new BufferAttribute(positions, 3));
    particlesGeo.setAttribute('color', new BufferAttribute(colors, 3));
    const particleTex = createParticleTexture();
    const particlesMat = new PointsMaterial({
      size: isCompactViewport ? 0.08 : 0.065,
      map: particleTex ?? undefined,
      vertexColors: true,
      transparent: true,
      opacity: 0.72,
      depthWrite: false,
      blending: AdditiveBlending,
    });
    const particlesMesh = new Points(particlesGeo, particlesMat);
    scene.add(particlesMesh);
    disposables.push(particlesGeo, particlesMat);
    if (particleTex) disposables.push(particleTex);

    // Interactive Pointer & Drag State
    const pointer = {
      hoverX: 0,
      hoverY: 0,
      dragging: false,
      lastX: 0,
      lastY: 0,
      startX: 0,
      startY: 0,
      movedDist: 0,
      targetRotX: 0.08,
      targetRotY: 0,
      currentRotX: 0.08,
      currentRotY: 0,
    };

    const triggerPulse = () => {
      pulseStateRef.current = { active: true, progress: 0 };
      onPulseRef.current?.();
    };

    const onPointerDown = (e: PointerEvent) => {
      pointer.dragging = true;
      pointer.lastX = e.clientX;
      pointer.lastY = e.clientY;
      pointer.startX = e.clientX;
      pointer.startY = e.clientY;
      pointer.movedDist = 0;
      renderer.domElement.setPointerCapture?.(e.pointerId);
    };

    const onPointerMove = (e: PointerEvent) => {
      const rect = renderer.domElement.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        pointer.hoverX = ((e.clientX - rect.left) / rect.width - 0.5) * 2;
        pointer.hoverY = ((e.clientY - rect.top) / rect.height - 0.5) * 2;
      }
      if (!pointer.dragging) return;
      const dx = e.clientX - pointer.lastX;
      const dy = e.clientY - pointer.lastY;
      pointer.lastX = e.clientX;
      pointer.lastY = e.clientY;
      pointer.movedDist += Math.hypot(dx, dy);
      pointer.targetRotY += dx * 0.008;
      pointer.targetRotX = Math.max(-0.7, Math.min(0.7, pointer.targetRotX + dy * 0.006));
    };

    const onPointerUp = (e: PointerEvent) => {
      if (pointer.dragging && pointer.movedDist < 7) {
        triggerPulse();
      }
      pointer.dragging = false;
      try {
        renderer.domElement.releasePointerCapture?.(e.pointerId);
      } catch {
        // Ignore if capture was not acquired
      }
    };

    renderer.domElement.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerUp);

    const resizeObserver = new ResizeObserver(updateSize);
    resizeObserver.observe(container);

    // Animation Loop
    let rafId = 0;
    const clock = new Clock();

    const animate = () => {
      rafId = window.requestAnimationFrame(animate);
      const delta = Math.min(clock.getDelta(), 0.05);
      const elapsed = clock.elapsedTime;
      const isReduced = reducedMotionRef.current;

      // Smooth pointer drag & gentle return-to-center damping
      if (isReduced && !pointer.dragging) {
        pointer.currentRotX = pointer.targetRotX;
        pointer.currentRotY = pointer.targetRotY;
      } else {
        if (!pointer.dragging) {
          pointer.targetRotX += (0.08 - pointer.targetRotX) * 0.015;
        }
        pointer.currentRotX += (pointer.targetRotX - pointer.currentRotX) * 0.12;
        pointer.currentRotY += (pointer.targetRotY - pointer.currentRotY) * 0.12;
      }

      const idleYaw = isReduced ? 0 : Math.sin(elapsed * 0.45) * 0.16;
      sculptureGroup.rotation.x = pointer.currentRotX;
      sculptureGroup.rotation.y = pointer.currentRotY + idleYaw;

      if (!isReduced) {
        // Subtle mouse-following camera parallax
        camera.position.x += (pointer.hoverX * 0.42 - camera.position.x) * 0.05;
        camera.position.y += (-pointer.hoverY * 0.28 - camera.position.y) * 0.05;
        camera.lookAt(0, 0, 0);

        // Heartbeat idle scale & orbital rotation
        const beat = 1 + Math.sin(elapsed * 2.3) * 0.028 + Math.sin(elapsed * 4.6) * 0.012;
        heartMesh.scale.setScalar(beat);

        outerRingGroup.rotation.z += delta * 0.38;
        outerRingGroup.rotation.y += delta * 0.14;
        innerRingGroup.rotation.z -= delta * 0.52;
        innerRingGroup.rotation.x += delta * 0.18;

        particlesMesh.rotation.y += delta * 0.035;
        particlesMesh.position.y = Math.sin(elapsed * 0.4) * 0.08;
      } else {
        camera.position.x = 0;
        camera.position.y = 0;
        camera.lookAt(0, 0, 0);
        heartMesh.scale.setScalar(1);
      }

      // Click-triggered energy pulse shockwave
      if (pulseStateRef.current.active) {
        pulseStateRef.current.progress += delta * (isReduced ? 2.4 : 1.35);
        const p = pulseStateRef.current.progress;
        if (p >= 1) {
          pulseStateRef.current.active = false;
          pulseMesh.visible = false;
          pulseMat.opacity = 0;
          heartMat.emissiveIntensity = 0.7;
          energyTubeMat.emissiveIntensity = 1.45;
        } else {
          pulseMesh.visible = true;
          const scale = 0.9 + p * 2.6;
          pulseMesh.scale.setScalar(scale);
          pulseMat.opacity = (1 - p) * 0.85;
          const surge = Math.sin(p * Math.PI);
          heartMat.emissiveIntensity = 0.7 + surge * 1.4;
          energyTubeMat.emissiveIntensity = 1.45 + surge * 2.1;
        }
      }

      renderer.render(scene, camera);
    };

    animate();

    return () => {
      window.cancelAnimationFrame(rafId);
      resizeObserver.disconnect();
      renderer.domElement.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
      renderer.domElement.removeEventListener('webglcontextlost', handleContextLost);
      for (const item of disposables) {
        item.dispose();
      }
      renderer.dispose();
      if (renderer.domElement.parentNode === container) {
        container.removeChild(renderer.domElement);
      }
    };
  }, []);

  return (
    <div
      ref={containerRef}
      tabIndex={0}
      role="region"
      aria-label="Interactive 3D humanitarian heart and shield sculpture. Drag to rotate, click or press Enter to trigger energy pulse."
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          pulseStateRef.current = { active: true, progress: 0 };
          onPulseRef.current?.();
        }
      }}
      className="h-full w-full cursor-grab active:cursor-grabbing focus:outline-none"
    />
  );
}
