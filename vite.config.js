import { defineConfig } from 'vite';
import { atosStudioPlugin } from './server/studioPlugin.js';

// Relative base so the build works at any path (e.g. GitHub Pages /<repo>/).
export default defineConfig({
  base: './',
  server: {
    allowedHosts: true,
    cors: true,
  },
  optimizeDeps: {
    include: [
      'three',
      'mp4-muxer',
      'three/addons/controls/OrbitControls.js',
      'three/addons/controls/TransformControls.js',
      'three/addons/exporters/GLTFExporter.js',
    ],
  },
  plugins: [atosStudioPlugin()],
});
