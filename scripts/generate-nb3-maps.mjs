#!/usr/bin/env node
/**
 * Generate Nano Banana 3 metric depth & camera-space 3D surface normal maps
 * from an input photo (e.g. in 01_Vstup_Foto) into 02_Mapy_NB3.
 *
 * Supports:
 *  - Google Gemini Interactions API v1beta (GEMINI_API_KEY, model: gemini-nano-banana-3)
 *  - fal.ai Dense Perception endpoint (FAL_KEY, model: google/nano-banana-3/dense-perception)
 */
import fs from 'node:fs';
import path from 'node:path';

export const NB3_DEPTH_PROMPT =
  '[TASK: MONOCULAR_METRIC_DEPTH] Produce a metric depth visualization for this image using strictly ' +
  'this continuous rainbow color gradient in meters (do not use any other colormap): black at 0m, ' +
  'dark red at 0.38m, red at 0.80m, orange at 1.28m, yellow at 1.83m, yellow-green at 2.47m, ' +
  'green at 3.23m, aquamarine at 4.14m, cyan at 5.28m, sky blue at 6.73m, blue at 8.71m, ' +
  'violet at 11.6m, magenta at 16.5m, pink at 27.4m, pale pink at 50m, and white at infinity. ' +
  'Along receding ground planes, start at the true physical distance of the bottom image border ' +
  '(~1m on close-ups, ~2m in rooms, ~5-7m cyan/sky blue in street scenes) and blend smoothly ' +
  'without original colors, textures, or shadows.';

export const NB3_NORMALS_PROMPT =
  '[TASK: SURFACE_NORMAL_ESTIMATION] Generate a camera-space 3D surface normal map aligned 1:1 with ' +
  'every pixel of this image (+x right, +y up, +z toward viewer; R = (1 - nx)/2 * 255, ' +
  'G = (1 + ny)/2 * 255, B = (1 + nz)/2 * 255): camera-facing (+Z) is light blue (128, 128, 255), ' +
  'left-facing (-X) is pinkish red (255, 128, 128), right-facing (+X) is teal (0, 128, 128), ' +
  'upward-facing (+Y) is light green (128, 255, 128), downward-facing (-Y) is purple (128, 0, 128), ' +
  'tilted up+camera is pale cyan (128, 218, 218), tilted down+camera is indigo-violet (128, 37, 218), ' +
  'tilted left+camera is orchid pink (218, 128, 218), and tilted right+camera is medium blue (37, 128, 218). ' +
  'Surfaces facing directly toward the camera (+Z) must be solid, uniform light blue (128, 128, 255), ' +
  'not pink, purple, violet, or magenta. Strip away all lighting, shadows, and textures.';

async function callGeminiInteractions(imagePath, prompt, apiKey) {
  const ext = path.extname(imagePath).toLowerCase();
  const mimeType = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
  const b64 = fs.readFileSync(imagePath).toString('base64');
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/interactions?key=${encodeURIComponent(apiKey)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'gemini-nano-banana-3',
        input: [
          { type: 'image', mime_type: mimeType, data: b64 },
          { type: 'text', text: prompt },
        ],
        generation_config: { thinking_level: 'high' },
        response_format: { type: 'image', mime_type: 'image/png', image_size: '2K' },
      }),
    },
  );
  if (!res.ok) throw new Error(`Gemini API HTTP ${res.status}: ${await res.text()}`);
  const data = await res.json();
  const b64Out =
    data?.output_image?.data ||
    data?.steps?.flatMap(s => s.content || []).find(c => c.type === 'image' && c.data)?.data;
  if (!b64Out) throw new Error('Gemini API response contained no output image.');
  return Buffer.from(b64Out, 'base64');
}

async function callFalDensePerception(imagePath, task, falKey) {
  const ext = path.extname(imagePath).toLowerCase();
  const mimeType = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
  const dataUri = `data:${mimeType};base64,${fs.readFileSync(imagePath).toString('base64')}`;
  const res = await fetch('https://fal.run/google/nano-banana-3/dense-perception', {
    method: 'POST',
    headers: { Authorization: `Key ${falKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      image_url: dataUri,
      task,
      resolution: '2K',
      thinking_level: 'high',
      sync_mode: true,
    }),
  });
  if (!res.ok) throw new Error(`fal.ai HTTP ${res.status}: ${await res.text()}`);
  const json = await res.json();
  const url = json?.image?.url;
  if (!url) throw new Error('fal.ai returned no image URL');
  if (url.startsWith('data:')) return Buffer.from(url.split(',')[1], 'base64');
  const imgRes = await fetch(url);
  return Buffer.from(await imgRes.arrayBuffer());
}

export async function generateNb3MapsForPhoto(photoPath, outMapsDir) {
  const geminiKey = process.env.GEMINI_API_KEY;
  const falKey = process.env.FAL_KEY;
  if (!geminiKey && !falKey) {
    throw new Error('Set GEMINI_API_KEY or FAL_KEY to invoke Nano Banana 3 via external HTTP API.');
  }
  fs.mkdirSync(outMapsDir, { recursive: true });
  const stem = path.basename(photoPath).replace(/\.(png|jpe?g|webp)$/i, '');
  const colorDest = path.join(outMapsDir, `${stem}_color${path.extname(photoPath).toLowerCase()}`);
  const depthDest = path.join(outMapsDir, `${stem}_depth.png`);
  const normalsDest = path.join(outMapsDir, `${stem}_normals.png`);

  fs.copyFileSync(photoPath, colorDest);
  const [depthBuf, normalsBuf] = await Promise.all([
    geminiKey
      ? callGeminiInteractions(photoPath, NB3_DEPTH_PROMPT, geminiKey)
      : callFalDensePerception(photoPath, 'metric_depth', falKey),
    geminiKey
      ? callGeminiInteractions(photoPath, NB3_NORMALS_PROMPT, geminiKey)
      : callFalDensePerception(photoPath, 'surface_normals', falKey),
  ]);
  fs.writeFileSync(depthDest, depthBuf);
  fs.writeFileSync(normalsDest, normalsBuf);
  return { stem, colorDest, depthDest, normalsDest };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const inputArg = process.argv[2];
  const studioRoot = process.env.ATOS_STUDIO_DIR || '/home/antigravity/Atos_3D_studio';
  const outDir = process.argv[3] || path.join(studioRoot, '02_Mapy_NB3');
  if (!inputArg) {
    console.error('Usage: node scripts/generate-nb3-maps.mjs <path-to-photo> [out-02_Mapy_NB3-dir]');
    process.exit(1);
  }
  generateNb3MapsForPhoto(path.resolve(inputArg), path.resolve(outDir))
    .then(r => console.log('Generated Nano Banana 3 maps:', r))
    .catch(err => { console.error(err.message); process.exit(1); });
}
