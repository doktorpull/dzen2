function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function isSafeUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  if (/^https?:\/\/[^\s<>"']+$/i.test(trimmed)) return true;
  if (/^\/[^\s<>"']*$/i.test(trimmed) && !trimmed.startsWith('//')) return true;
  return false;
}

function formatInline(raw: string): string {
  const codePlaceholders: string[] = [];
  let text = raw.replace(/`([^`]+)`/g, (_m, code: string) => {
    const idx = codePlaceholders.length;
    codePlaceholders.push(`<code>${escapeHtml(code)}</code>`);
    return `@@CODE_${idx}@@`;
  });

  const safeTagPlaceholders: string[] = [];
  text = text.replace(/<(\/?(?:b|strong|i|em|u|s|del|mark|sub|sup)|br\s*\/?)>/gi, (_m, tag: string) => {
    const normalized = tag.toLowerCase().startsWith('br') ? '<br />' : `<${tag.toLowerCase()}>`;
    const idx = safeTagPlaceholders.length;
    safeTagPlaceholders.push(normalized);
    return `@@TAG_${idx}@@`;
  });

  text = escapeHtml(text);

  text = text.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+&quot;([^"]*)&quot;)?\)/g, (_m, alt: string, url: string, title?: string) => {
    if (!isSafeUrl(url)) return alt;
    const titleAttr = title ? ` title="${title}"` : '';
    return `<img src="${url}" alt="${alt}"${titleAttr} />`;
  });

  text = text.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+&quot;([^"]*)&quot;)?\)/g, (_m, label: string, url: string, title?: string) => {
    if (!isSafeUrl(url)) return label;
    const titleAttr = title ? ` title="${title}"` : '';
    return `<a href="${url}" target="_blank" rel="noopener noreferrer"${titleAttr}>${label}</a>`;
  });

  text = text
    .replace(/\*\*\*([^*]+)\*\*\*/g, '<strong><em>$1</em></strong>')
    .replace(/___([^_]+)___/g, '<strong><em>$1</em></strong>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/__([^_]+)__/g, '<strong>$1</strong>')
    .replace(/~~([^~]+)~~/g, '<del>$1</del>')
    .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;]|$)/g, '$1<em>$2</em>')
    .replace(/(^|[\s(])_([^_\n]+)_(?=[\s).,!?:;]|$)/g, '$1<em>$2</em>');

  text = text.replace(/@@TAG_(\d+)@@/g, (_m, idx: string) => safeTagPlaceholders[Number(idx)] || '');
  text = text.replace(/@@CODE_(\d+)@@/g, (_m, idx: string) => codePlaceholders[Number(idx)] || '');
  return text;
}

function isTableSeparator(line: string): boolean {
  const cleaned = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  if (!cleaned.includes('-')) return false;
  return cleaned.split('|').every((cell) => /^\s*:?-{3,}:?\s*$/.test(cell));
}

function splitTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.trim());
}

export function markdownToFullHtml(markdown: string): string {
  const lines = (markdown || '').replace(/\r\n/g, '\n').split('\n');
  const htmlParts: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const rawLine = lines[i];
    const line = rawLine.trim();

    if (!line) {
      i += 1;
      continue;
    }

    const fenceMatch = line.match(/^```([a-zA-Z0-9_-]*)\s*$/);
    if (fenceMatch) {
      const lang = fenceMatch[1];
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length && lines[i].trim().startsWith('```')) {
        i += 1;
      }
      const classAttr = lang ? ` class="language-${escapeHtml(lang)}"` : '';
      htmlParts.push(`<pre><code${classAttr}>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
      continue;
    }

    const headingMatch = line.match(/^(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      htmlParts.push(`<h${level}>${formatInline(headingMatch[2].trim())}</h${level}>`);
      i += 1;
      continue;
    }

    if (/^([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
      htmlParts.push('<hr />');
      i += 1;
      continue;
    }

    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(line);
      i += 2;
      const bodyRows: string[][] = [];
      while (i < lines.length && lines[i].trim().includes('|') && !/^\s*$/.test(lines[i])) {
        bodyRows.push(splitTableRow(lines[i]));
        i += 1;
      }
      const thead = `<thead>\n<tr>${headers.map((h) => `<th>${formatInline(h)}</th>`).join('')}</tr>\n</thead>`;
      const tbody =
        bodyRows.length > 0
          ? `\n<tbody>\n${bodyRows
              .map(
                (row) =>
                  `<tr>${headers
                    .map((_, colIdx) => `<td>${formatInline(row[colIdx] || '')}</td>`)
                    .join('')}</tr>`,
              )
              .join('\n')}\n</tbody>`
          : '';
      htmlParts.push(`<table>\n${thead}${tbody}\n</table>`);
      continue;
    }

    if (line.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i += 1;
      }
      const inner = quoteLines
        .filter((ql) => ql.length > 0)
        .map((ql) => formatInline(ql))
        .join('<br />\n');
      htmlParts.push(`<blockquote><p>${inner}</p></blockquote>`);
      continue;
    }

    if (/^[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) {
        items.push(`  <li>${formatInline(lines[i].trim().replace(/^[-*+]\s+/, ''))}</li>`);
        i += 1;
      }
      htmlParts.push(`<ul>\n${items.join('\n')}\n</ul>`);
      continue;
    }

    if (/^\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        items.push(`  <li>${formatInline(lines[i].trim().replace(/^\d+\.\s+/, ''))}</li>`);
        i += 1;
      }
      htmlParts.push(`<ol>\n${items.join('\n')}\n</ol>`);
      continue;
    }

    const paraLines: string[] = [];
    while (i < lines.length) {
      const curRaw = lines[i];
      const cur = curRaw.trim();
      if (
        !cur ||
        cur.startsWith('```') ||
        /^(#{1,6})\s+/.test(cur) ||
        /^([-*_])(?:\s*\1){2,}\s*$/.test(cur) ||
        cur.startsWith('>') ||
        /^[-*+]\s+/.test(cur) ||
        /^\d+\.\s+/.test(cur) ||
        (cur.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
      ) {
        break;
      }
      paraLines.push(formatInline(cur));
      i += 1;
    }
    if (paraLines.length > 0) {
      htmlParts.push(`<p>${paraLines.join('<br />\n')}</p>`);
    }
  }

  if (htmlParts.length <= 1) {
    return htmlParts.join('\n');
  }

  const spaced: string[] = [];
  for (let idx = 0; idx < htmlParts.length; idx++) {
    const cur = htmlParts[idx];
    if (idx > 0) {
      const prev = htmlParts[idx - 1];
      const prevIsHeading = /^<h[1-6][\s>]/i.test(prev);
      const isHr = /^<hr\s*\/?>$/i.test(prev) || /^<hr\s*\/?>$/i.test(cur);
      if (!prevIsHeading && !isHr) {
        spaced.push('<p><br></p>');
      }
    }
    spaced.push(cur);
  }
  return spaced.join('\n');
}
