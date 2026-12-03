import { NODE_DEFINITIONS, STATUS_LABELS } from './mapping.mjs';

export function svgElement(name, attributes = {}) {
  const element = document.createElementNS('http://www.w3.org/2000/svg', name);
  for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, value);
  return element;
}

const positions = {
  market: [14, 170], financial: [14, 474], factors: [153, 322],
  quant: [292, 80], equity: [292, 241], macro: [292, 402], sentiment: [292, 563],
  diagnosis: [431, 563], debate: [570, 322], riskguard: [709, 322],
  risk: [848, 322], trader: [987, 322],
};
const analystNodes = ['quant', 'equity', 'macro'];
const connections = [
  ['market', 'factors'], ['financial', 'factors'],
  ...[...analystNodes, 'sentiment'].map((id) => ['factors', id]),
  ...analystNodes.map((id) => [id, 'debate']),
  ['sentiment', 'diagnosis'], ['diagnosis', 'debate'], ['debate', 'riskguard'],
  ['riskguard', 'risk'], ['risk', 'trader'],
];
const iconPaths = {
  market: 'M2 14l4-5 3 3 5-6 4 3M2 17h16',
  financial: 'M3 3h14v14H3zM6 7h8M6 10h8M6 13h5',
  factors: 'M4 4h4v4H4zM12 4h4v4h-4zM8 13h4v4H8zM6 8l3 5m5-5-3 5',
  analyst: 'M7 7a3 3 0 1 0 6 0 3 3 0 0 0-6 0zm-2 9c0-4 10-4 10 0',
  debate: 'M4 4l6 13 6-13M7 10h6',
  diagnosis: 'M3 3h14v14H3zM6 13l3-3 2 1 3-4',
  riskguard: 'M10 2l7 3v6c0 3-4 6-7 7-3-1-7-4-7-7V5zM6 10l3 3 5-5',
  risk: 'M10 2l7 3v6c0 3-4 6-7 7-3-1-7-4-7-7V5zM10 6v5m0 2v1',
  trader: 'M3 3h14v14H3zM6 13l3-4 2 2 3-4',
};
const nodeWidth = 116;
const nodeHeight = 58;

export function createWorkflow(svg, select) {
  const defs = svgElement('defs');
  for (const active of [false, true]) {
    const marker = svgElement('marker', {
      id: active ? 'arrow-active' : 'arrow-idle', viewBox: '0 0 10 10',
      refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto',
    });
    marker.append(svgElement('path', { d: 'M0 0 10 5 0 10z', class: active ? 'arrow active' : 'arrow' }));
    defs.append(marker);
  }
  svg.append(defs);
  const edges = connections.map(([source, target]) => {
    const [sx, sy] = positions[source];
    const [tx, ty] = positions[target];
    const x = sx + nodeWidth;
    const y = sy + nodeHeight / 2;
    const end = ty + nodeHeight / 2;
    const bend = Math.min(32, (tx - x) / 2);
    const d = `M${x} ${y} C${x + bend} ${y} ${tx - bend} ${end} ${tx} ${end}`;
    const wire = svgElement('path', { d, class: 'wire', 'marker-end': 'url(#arrow-idle)' });
    const point = svgElement('path', { d, pathLength: 100, class: 'flow-point' });
    svg.append(wire, point);
    return { source, target, wire, point };
  });
  const cards = Object.entries(NODE_DEFINITIONS).map(([id, { title }]) => {
    const [x, y] = positions[id];
    const foreign = svgElement('foreignObject', { x, y, width: nodeWidth, height: nodeHeight });
    const button = document.createElement('button');
    button.type = 'button';
    const icon = svgElement('svg', { viewBox: '0 0 20 20', width: 16, height: 16, 'aria-hidden': 'true' });
    icon.append(svgElement('path', { d: iconPaths[id] ?? iconPaths.analyst,
      fill: 'none', stroke: 'currentColor', 'stroke-width': 1.45, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }));
    const lines = document.createElement('span');
    const heading = document.createElement('strong');
    heading.textContent = title;
    const caption = document.createElement('small');
    const status = document.createElement('span');
    status.className = 'node-status';
    lines.append(heading, caption, status);
    button.append(icon, lines);
    button.addEventListener('click', () => select(id));
    foreign.append(button);
    svg.append(foreign);
    return { id, button, caption, status };
  });

  return (nodes, selected) => {
    for (const { source, target, wire, point } of edges) {
      const active = ['completed', 'running'].includes(nodes[source].status) && nodes[target].status !== 'unused';
      wire.classList.toggle('active', active);
      point.classList.toggle('active', active);
      wire.setAttribute('marker-end', active ? 'url(#arrow-active)' : 'url(#arrow-idle)');
    }
    for (const { id, button, caption, status } of cards) {
      const node = nodes[id];
      button.className = `node ${node.status}`;
      button.setAttribute('aria-pressed', String(id === selected));
      caption.textContent = node.caption;
      status.textContent = STATUS_LABELS[node.status];
    }
  };
}
