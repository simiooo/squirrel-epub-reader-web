import hljs from 'highlight.js';

/**
 * Recursively extract text content from an element, preserving whitespace and line breaks
 */
function extractTextContent(element: Element): string {
  let text = '';

  for (const node of element.childNodes) {
    if (node.nodeType === Node.TEXT_NODE) {
      text += node.textContent || '';
    } else if (node.nodeType === Node.ELEMENT_NODE) {
      const el = node as Element;
      const tagName = el.tagName.toLowerCase();

      if (tagName === 'br') {
        text += '\n';
      } else {
        text += extractTextContent(el);
      }
    }
  }

  return text;
}

/**
 * Detect programming language from code content
 */
function detectLanguage(code: string): string | null {
  const patterns: Record<string, RegExp[]> = {
    cpp: [
      /#include\s*[<"]/,
      /\b(int|void|char|float|double|bool|auto|const|static|extern|inline)\s+\w+\s*\(/,
      /\b(std::|cout|cin|endl|vector|map|set|string)\b/,
      /\b(class|struct|namespace|template|typename|public:|private:|protected:)\b/,
    ],
    c: [
      /#include\s*[<"]/,
      /\b(int|void|char|float|double|const|static|extern|inline|struct|typedef)\s+\w+/,
      /\b(printf|scanf|malloc|free|sizeof|NULL)\b/,
      /\b(int|void|char|float|double)\s*\*\s*\w+\s*\(/,
    ],
    javascript: [
      /\b(const|let|var)\s+\w+\s*[=:]/,
      /\b(function|class|extends|import|export|from|async|await|=>)\b/,
      /\b(console|document|window|require|module|exports)\b/,
      /\b(typeof|instanceof|new|this)\b/,
    ],
    typescript: [
      /:\s*(string|number|boolean|any|void|never|unknown)\b/,
      /\b(interface|type|enum|namespace|declare|abstract|implements)\b/,
      /\b(const|let|var)\s+\w+\s*:\s*\w+/,
    ],
    python: [
      /\b(def|class|import|from|as|if|elif|else|for|while|try|except|finally|with|lambda)\b/,
      /\b(print|len|range|list|dict|set|tuple|str|int|float)\s*\(/,
      /:\s*\n\s+/,
      /#.*$/m,
    ],
    java: [
      /\b(public|private|protected|static|final|abstract|class|interface|extends|implements)\b/,
      /\b(System\.out\.print|println|main\s*\(\s*String)/,
      /\b(int|void|String|boolean|double|float|char|long|short|byte)\s+\w+/,
    ],
    go: [
      /\b(package|import|func|type|struct|interface|var|const|defer|go|chan|range)\b/,
      /\b(fmt\.Print|log\.|os\.|http\.|strings\.)/,
      /:=\s+/,
    ],
    rust: [
      /\b(fn|let|mut|const|struct|enum|impl|trait|match|if|else|loop|while|for|use|mod|pub)\b/,
      /\b(println!|vec!|Some|None|Ok|Err)\b/,
      /&\w+|&mut\s+\w+/,
    ],
    bash: [
      /^#!/,
      /\b(echo|cd|ls|pwd|cat|grep|sed|awk|chmod|chown|mkdir|rmdir|rm|cp|mv)\b/,
      /\$\w+|\$\{[^}]+\}/,
      /\|\s*\w+/,
    ],
    html: [
      /<\/?[a-zA-Z][^>]*>/,
      /\b(html|head|body|div|span|p|a|img|script|style|link|meta)\b/,
    ],
    css: [
      /[.#]\w+\s*\{/,
      /\b(color|background|font|margin|padding|border|display|position|width|height)\s*:/,
      /\b(px|em|rem|%|vh|vw)\b/,
    ],
    sql: [
      /\b(SELECT|INSERT|UPDATE|DELETE|FROM|WHERE|JOIN|LEFT|RIGHT|INNER|OUTER|GROUP|ORDER|BY|HAVING|LIMIT)\b/i,
      /\b(CREATE|TABLE|ALTER|DROP|INDEX|PRIMARY|KEY|FOREIGN|REFERENCES)\b/i,
    ],
  };

  for (const [lang, regexes] of Object.entries(patterns)) {
    const matchCount = regexes.filter((regex) => regex.test(code)).length;
    if (matchCount >= Math.ceil(regexes.length / 2)) {
      return lang;
    }
  }

  try {
    const result = hljs.highlightAuto(code);
    if (result.relevance > 5) {
      return result.language || null;
    }
  } catch {
    // Ignore auto-detection errors
  }

  return null;
}

function escapeHtml(text: string): string {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

function highlightCodeString(codeText: string, explicitLang?: string | null): { html: string; language: string | null } {
  const language = explicitLang || detectLanguage(codeText);
  try {
    if (language && hljs.getLanguage(language)) {
      return {
        html: hljs.highlight(codeText, { language }).value,
        language,
      };
    }
    const auto = hljs.highlightAuto(codeText);
    return {
      html: auto.value,
      language: auto.language || null,
    };
  } catch {
    return {
      html: escapeHtml(codeText),
      language: null,
    };
  }
}

/**
 * Process code blocks directly on an already-parsed Document to avoid redundant DOMParser passes.
 * Preserves any embedded images/anchors so content is never accidentally stripped.
 */
export function processCodeBlocksInDocument(doc: Document): void {
  // 1. Multi-line <tt> code blocks (commonly produced by Calibre/DocBook EPUBs)
  const ttElements = doc.querySelectorAll('tt');
  ttElements.forEach((tt) => {
    // Do not strip embedded media or links (e.g., O'Reilly inline callout icons)
    if (tt.querySelector('img, svg, a[href]') !== null) {
      return;
    }

    const hasLineBreaks =
      tt.querySelector('br') !== null ||
      tt.innerHTML.includes('\n') ||
      Boolean(tt.textContent?.includes('\n'));

    if (!hasLineBreaks) {
      return;
    }

    const codeText = extractTextContent(tt);
    if (!codeText.trim()) return;

    const { html: highlightedCode, language } = highlightCodeString(codeText);

    const pre = doc.createElement('pre');
    const code = doc.createElement('code');
    code.className = language ? `hljs language-${language}` : 'hljs';
    code.innerHTML = highlightedCode;
    pre.appendChild(code);

    const originalClasses = Array.from(tt.classList).filter((c) => !c.startsWith('calibre'));
    if (originalClasses.length > 0) {
      pre.classList.add(...originalClasses);
    }

    tt.replaceWith(pre);
  });

  // 2. Standard <pre><code> blocks that haven't been highlighted yet
  const preCodeElements = doc.querySelectorAll('pre > code');
  preCodeElements.forEach((codeEl) => {
    if (codeEl.classList.contains('hljs')) return;
    if (codeEl.querySelector('img, svg, a[href]') !== null) return;

    const codeText = extractTextContent(codeEl);
    if (!codeText.trim()) return;

    const langClass = Array.from(codeEl.classList).find((c) => c.startsWith('language-') || c.startsWith('lang-'));
    const explicitLang = langClass ? langClass.replace(/^(language-|lang-)/, '') : null;

    const { html: highlightedCode, language } = highlightCodeString(codeText, explicitLang);
    codeEl.innerHTML = highlightedCode;
    codeEl.classList.add('hljs');
    if (language && !codeEl.classList.contains(`language-${language}`)) {
      codeEl.classList.add(`language-${language}`);
    }
  });
}

/**
 * Process code blocks in HTML content string
 */
export function processCodeBlocks(htmlContent: string): string {
  const parser = new DOMParser();
  const doc = parser.parseFromString(htmlContent, 'text/html');
  processCodeBlocksInDocument(doc);
  return doc.body.innerHTML;
}

/**
 * Check if content has code blocks that need processing
 */
export function hasCodeBlocks(htmlContent: string): boolean {
  const parser = new DOMParser();
  const doc = parser.parseFromString(htmlContent, 'text/html');
  const ttElements = doc.querySelectorAll('tt');

  return Array.from(ttElements).some((tt) => {
    return (
      tt.querySelector('br') !== null ||
      tt.innerHTML.includes('\n') ||
      Boolean(tt.textContent?.includes('\n'))
    );
  });
}
