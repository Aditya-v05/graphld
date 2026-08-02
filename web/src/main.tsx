import { createRoot } from 'react-dom/client';
import { App } from './App.js';
import './index.css';

/**
 * No StrictMode, on purpose.
 *
 * StrictMode double-invokes effects in development, which means mounting a WebGL context,
 * destroying it and mounting another. For an imperative canvas that is precisely the
 * teardown hazard the design warns about, and it buys nothing here — the graph owns its own
 * loop and holds no React state to double-check.
 */
const root = document.getElementById('root');
if (root === null) throw new Error('no #root');
createRoot(root).render(<App />);
