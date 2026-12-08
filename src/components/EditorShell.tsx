"use client";

import dynamic from "next/dynamic";

// MapLibre and three.js touch window/WebGL at import time, so the editor renders only in the browser.
const Editor = dynamic(() => import("./Editor"), {
  ssr: false,
  loading: () => <div className="flex h-dvh items-center justify-center text-sm text-slate-500">Loading editor…</div>,
});

export default function EditorShell() {
  return <Editor />;
}
