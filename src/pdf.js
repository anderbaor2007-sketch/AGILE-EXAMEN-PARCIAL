const REEMPLAZOS = { '—': '-', '–': '-', '…': '...', '“': '"', '”': '"', '‘': "'", '’': "'", '•': '-' };

function ancho(texto, tam) {
  let w = 0;
  for (const c of texto) w += /[ijl.,:;'|!]/.test(c) ? 250 : /[ftIr\-/ ()]/.test(c) ? 300 : /[mMwW]/.test(c) ? 800 : /[0-9]/.test(c) ? 556 : /[A-Z]/.test(c) ? 667 : 530;
  return (w * tam) / 1000;
}

function ajustar(texto, tam, max) {
  if (ancho(texto, tam) <= max) return texto;
  let t = texto;
  while (t.length > 1 && ancho(`${t}...`, tam) > max) t = t.slice(0, -1);
  return `${t.trimEnd()}...`;
}

const codificar = (s) => [...String(s)].map((c) => REEMPLAZOS[c] ?? c).map((c) => (c.charCodeAt(0) > 255 ? '?' : c)).join('').replace(/([\\()])/g, '\\$1');
const num = (n) => Number(n.toFixed(2));

class Pdf {
  constructor(w, h) { this.w = w; this.h = h; this.paginas = []; this.actual = null; }

  pagina() { this.actual = []; this.paginas.push(this.actual); }

  texto(x, y, s, { tam = 9, negrita = false, color = [0, 0, 0], alinear = 'izq' } = {}) {
    const t = String(s);
    const px = alinear === 'der' ? x - ancho(t, tam) : alinear === 'centro' ? x - ancho(t, tam) / 2 : x;
    this.actual.push(`BT /${negrita ? 'F2' : 'F1'} ${tam} Tf ${color.map(num).join(' ')} rg ${num(px)} ${num(y)} Td (${codificar(t)}) Tj ET`);
  }

  rect(x, y, w, h, color) { this.actual.push(`${color.map(num).join(' ')} rg ${num(x)} ${num(y)} ${num(w)} ${num(h)} re f`); }

  linea(x1, y1, x2, y2, color = [0.8, 0.8, 0.8]) { this.actual.push(`${color.map(num).join(' ')} RG 0.5 w ${num(x1)} ${num(y1)} m ${num(x2)} ${num(y2)} l S`); }

  construir() {
    const objs = [];
    const add = (s) => { objs.push(s); return objs.length; };
    add('<< /Type /Catalog /Pages 2 0 R >>');
    const hijos = this.paginas.map((_, i) => `${5 + i * 2} 0 R`).join(' ');
    add(`<< /Type /Pages /Kids [${hijos}] /Count ${this.paginas.length} >>`);
    add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
    add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
    this.paginas.forEach((ops, i) => {
      const contenido = ops.join('\n');
      add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${this.w} ${this.h}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${6 + i * 2} 0 R >>`);
      add(`<< /Length ${contenido.length} >>\nstream\n${contenido}\nendstream`);
    });
    let out = '%PDF-1.4\n';
    const offsets = objs.map((o, i) => { const pos = out.length; out += `${i + 1} 0 obj\n${o}\nendobj\n`; return pos; });
    const xref = out.length;
    out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((p) => `${String(p).padStart(10, '0')} 00000 n \n`).join('')}`;
    out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return Buffer.from(out, 'latin1');
  }
}

module.exports = { Pdf, ajustar, ancho };
