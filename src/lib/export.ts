/** File writers: binary STL, 3MF (multi-part, coloured) and a ZIP of per-part STLs. */

import { strToU8, zipSync } from "fflate";
import type { Mesh } from "./mesh";

export interface NamedMesh {
  name: string;
  color: string; // #rrggbb
  mesh: Mesh;
}

export function toBinaryStl(meshes: Mesh[], header = "terraprint"): Uint8Array {
  const total = meshes.reduce((n, m) => n + m.indices.length / 3, 0);
  const buf = new ArrayBuffer(84 + 50 * total);
  const dv = new DataView(buf);
  const head = strToU8(header.slice(0, 79));
  new Uint8Array(buf, 0, head.length).set(head);
  dv.setUint32(80, total, true);
  let o = 84;
  for (const m of meshes) {
    const p = m.positions, idx = m.indices;
    for (let t = 0; t < idx.length; t += 3) {
      const a = idx[t] * 3, b = idx[t + 1] * 3, c = idx[t + 2] * 3;
      const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
      const vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2];
      let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      const len = Math.hypot(nx, ny, nz) || 1;
      nx /= len; ny /= len; nz /= len;
      dv.setFloat32(o, nx, true); dv.setFloat32(o + 4, ny, true); dv.setFloat32(o + 8, nz, true);
      o += 12;
      for (const q of [a, b, c]) {
        dv.setFloat32(o, p[q], true); dv.setFloat32(o + 4, p[q + 1], true); dv.setFloat32(o + 8, p[q + 2], true);
        o += 12;
      }
      dv.setUint16(o, 0, true);
      o += 2;
    }
  }
  return new Uint8Array(buf);
}

const fmt = (x: number) => (Math.round(x * 1000) / 1000).toString();
const esc = (s: string) => s.replace(/[<>&"]/g, (ch) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" })[ch]!);

/** 3MF core: one mesh object per part (each with its own base material colour), grouped into a
 * single assembly object so slicers load it as one model with several parts. */
export function to3mf(parts: NamedMesh[], title: string): Uint8Array {
  const xml: string[] = [];
  xml.push(
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">',
    `<metadata name="Title">${esc(title)}</metadata>`,
    '<metadata name="Application">terraprint</metadata>',
    "<resources>",
    '<basematerials id="1">',
  );
  for (const p of parts) xml.push(`<base name="${esc(p.name)}" displaycolor="${p.color.toUpperCase()}FF"/>`);
  xml.push("</basematerials>");
  parts.forEach((p, k) => {
    xml.push(`<object id="${k + 2}" type="model" name="${esc(p.name)}" pid="1" pindex="${k}"><mesh><vertices>`);
    const pos = p.mesh.positions;
    const chunk: string[] = [];
    for (let v = 0; v < pos.length; v += 3) {
      chunk.push(`<vertex x="${fmt(pos[v])}" y="${fmt(pos[v + 1])}" z="${fmt(pos[v + 2])}"/>`);
    }
    xml.push(chunk.join(""), "</vertices><triangles>");
    chunk.length = 0;
    const idx = p.mesh.indices;
    for (let t = 0; t < idx.length; t += 3) chunk.push(`<triangle v1="${idx[t]}" v2="${idx[t + 1]}" v3="${idx[t + 2]}"/>`);
    xml.push(chunk.join(""), "</triangles></mesh></object>");
  });
  const assembly = parts.length + 2;
  xml.push(`<object id="${assembly}" type="model" name="${esc(title)}"><components>`);
  parts.forEach((_, k) => xml.push(`<component objectid="${k + 2}"/>`));
  xml.push("</components></object>", "</resources>", `<build><item objectid="${assembly}"/></build>`, "</model>");

  const contentTypes =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>' +
    "</Types>";
  const rels =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>' +
    "</Relationships>";
  return zipSync(
    {
      "[Content_Types].xml": strToU8(contentTypes),
      "_rels/.rels": strToU8(rels),
      "3D/3dmodel.model": strToU8(xml.join("\n")),
    },
    { level: 6 },
  );
}

export function toStlZip(parts: NamedMesh[]): Uint8Array {
  const files: Record<string, Uint8Array> = {};
  for (const p of parts) files[`${p.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.stl`] = toBinaryStl([p.mesh], p.name);
  return zipSync(files, { level: 6 });
}

export function download(data: Uint8Array, filename: string, type: string) {
  const url = URL.createObjectURL(new Blob([data as BlobPart], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
