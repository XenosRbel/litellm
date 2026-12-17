"use client";

import { useEffect, useRef, useState, type MouseEvent, type ReactNode, type RefObject } from "react";
import { useMediaQuery, useResizeObserver } from "usehooks-ts";

import styles from "./LoginPage.module.css";

const NODE_COUNT = 56;
const LINK_DISTANCE = 150;
const POINTER_DISTANCE = 200;
const PAPER = "245, 245, 243";

type NetworkNode = {
  x: number;
  y: number;
  vx: number;
  vy: number;
};

type Point = {
  x: number;
  y: number;
};

function createNodes(): NetworkNode[] {
  return Array.from({ length: NODE_COUNT }, () => ({
    x: Math.random(),
    y: Math.random(),
    vx: (Math.random() - 0.5) * 0.0006,
    vy: (Math.random() - 0.5) * 0.0006,
  }));
}

export function LoginShell({ caption, children }: { caption: string; children: ReactNode }) {
  return (
    <div className={styles.shell}>
      <section className={styles.visual} aria-hidden="true">
        <NeuralBackdrop className={styles.canvas} />
        <TerminalCaption text={caption} />
      </section>
      <main className={styles.panel}>{children}</main>
    </div>
  );
}

function TerminalCaption({ text }: { text: string }) {
  return (
    <p className={styles.terminal}>
      {text.split("\n").map((line, index) => (
        <span key={index} className={styles.terminalLine} style={{ animationDelay: `${index * 1.45}s` }}>
          {line}
        </span>
      ))}
    </p>
  );
}

function NeuralBackdrop({ className }: { className?: string }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [nodes] = useState<NetworkNode[]>(createNodes);
  const pointer = useRef<Point>({ x: -9999, y: -9999 });
  const reduceMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const { width = 0, height = 0 } = useResizeObserver({ ref: canvasRef as RefObject<HTMLCanvasElement> });

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || width === 0 || height === 0) return;
    const context = canvas.getContext("2d");
    if (!context) return;

    const ratio = window.devicePixelRatio || 1;
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    context.setTransform(ratio, 0, 0, ratio, 0, 0);

    let frame = 0;

    const paint = (time: number) => {
      context.clearRect(0, 0, width, height);
      const points: Point[] = nodes.map((node) => {
        if (!reduceMotion) {
          node.x = (node.x + node.vx + 1) % 1;
          node.y = (node.y + node.vy + 1) % 1;
        }
        return { x: node.x * width, y: node.y * height };
      });

      for (let i = 0; i < points.length; i++) {
        const a = points[i];
        for (let j = i + 1; j < points.length; j++) {
          const b = points[j];
          const distance = Math.hypot(a.x - b.x, a.y - b.y);
          if (distance >= LINK_DISTANCE) continue;
          context.strokeStyle = `rgba(${PAPER}, ${(1 - distance / LINK_DISTANCE) * 0.45})`;
          context.lineWidth = 1;
          context.beginPath();
          context.moveTo(a.x, a.y);
          context.lineTo(b.x, b.y);
          context.stroke();
          if (reduceMotion) continue;
          const progress = (time * 0.0006 + i * 0.17) % 1;
          context.fillStyle = `rgb(${PAPER})`;
          context.beginPath();
          context.arc(a.x + (b.x - a.x) * progress, a.y + (b.y - a.y) * progress, 2, 0, Math.PI * 2);
          context.fill();
        }

        const pointerDistance = Math.hypot(a.x - pointer.current.x, a.y - pointer.current.y);
        if (pointerDistance < POINTER_DISTANCE) {
          context.strokeStyle = `rgba(${PAPER}, ${1 - pointerDistance / POINTER_DISTANCE})`;
          context.lineWidth = 1;
          context.beginPath();
          context.moveTo(a.x, a.y);
          context.lineTo(pointer.current.x, pointer.current.y);
          context.stroke();
        }

        context.fillStyle = `rgb(${PAPER})`;
        context.beginPath();
        context.arc(a.x, a.y, 2.2, 0, Math.PI * 2);
        context.fill();
      }
    };

    const loop = (time: number) => {
      paint(time);
      frame = requestAnimationFrame(loop);
    };

    if (reduceMotion) {
      paint(0);
    } else {
      frame = requestAnimationFrame(loop);
    }

    return () => cancelAnimationFrame(frame);
  }, [nodes, reduceMotion, width, height]);

  const trackPointer = (event: MouseEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    pointer.current = { x: event.clientX - rect.left, y: event.clientY - rect.top };
  };

  const clearPointer = () => {
    pointer.current = { x: -9999, y: -9999 };
  };

  return (
    <div className={className} onMouseMove={trackPointer} onMouseLeave={clearPointer}>
      <canvas ref={canvasRef} />
    </div>
  );
}
