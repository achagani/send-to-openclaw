export const PANEL_ZOOM_LEVELS = [80, 90, 100, 110, 125, 150, 175, 200];
export const DEFAULT_PANEL_ZOOM = 100;

export function normalizePanelZoom(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return DEFAULT_PANEL_ZOOM;
  return PANEL_ZOOM_LEVELS.reduce((best, level) => Math.abs(level - numeric) < Math.abs(best - numeric) ? level : best, DEFAULT_PANEL_ZOOM);
}

export function stepPanelZoom(current, direction) {
  const zoom = normalizePanelZoom(current);
  const index = PANEL_ZOOM_LEVELS.indexOf(zoom);
  const next = direction === 'increase' ? Math.min(index + 1, PANEL_ZOOM_LEVELS.length - 1) : Math.max(index - 1, 0);
  return PANEL_ZOOM_LEVELS[next];
}

export function panelZoomCommand(event) {
  if ((!event.ctrlKey && !event.metaKey) || event.altKey) return null;
  if (event.key === '+' || event.key === '=' || event.code === 'Equal' || event.code === 'NumpadAdd') return 'increase';
  if (event.key === '-' || event.key === '_' || event.code === 'Minus' || event.code === 'NumpadSubtract') return 'decrease';
  if (event.key === '0' || event.code === 'Digit0' || event.code === 'Numpad0') return 'reset';
  return null;
}
