/* Formulas for Zotero's note editor. It draws them with KaTeX, as RemNote does, but without KaTeX's extension for
 * chemistry (mhchem), so `\ce{…}` shows in red there; and RemNote's clozes inside a formula mean nothing to it. */

/** Where the brace that opens at `at` closes, -1 when it doesn't. */
const closing = (s: string, at: number): number => {
  let open = 0;
  for (let i = at; i < s.length; i += 1) {
    if (s[i] === '\\') i += 1;
    else if (s[i] === '{') open += 1;
    else if (s[i] === '}') {
      open -= 1;
      if (!open) return i;
    }
  }
  return -1;
};

/** Each arrow of `\ce`: as it is drawn alone, and with a text above or below it. */
const ARROWS: Record<string, [alone: string, labelled: string]> = {
  '->': ['longrightarrow', 'xrightarrow'],
  '<-': ['longleftarrow', 'xleftarrow'],
  '<->': ['longleftrightarrow', 'xleftrightarrow'],
  '<-->': ['rightleftarrows', 'xrightleftarrows'],
  '<=>': ['rightleftharpoons', 'xrightleftharpoons'],
  '<=>>': ['rightleftharpoons', 'xrightleftharpoons'],
  '<<=>': ['rightleftharpoons', 'xrightleftharpoons'],
};

/** The bonds that `\bond{…}` names; what isn't here is drawn as a single one. */
const BONDS: Record<string, string> = {
  '=': '{=}',
  '2': '{=}',
  '#': '{\\equiv}',
  '3': '{\\equiv}',
  '...': '{\\cdot}{\\cdot}{\\cdot}',
  '....': '{\\cdot}{\\cdot}{\\cdot}{\\cdot}',
  '->': '{\\rightarrow}',
  '<-': '{\\leftarrow}',
};

/**
 * A sign that is a charge by mhchem's own rule: the name ends there, or a state follows (e-/h+, Zn2+(aq)); behind a + also a
 * bracket, a colon or a hyphen (p+-type).
 */
const CHARGE = /^[+-]+(?=[\s_},;\]/]|\([a-z]+\)|$)|^\++(?=[):-])/;

/** What stands in a sub- or superscript of `\ce`: names upright, a small letter alone slanted, a dot as a hole's •, `$…$` as it is. */
const script = (s: string): string =>
  s
    .split(/\$([^$]*)\$/)
    .map((part, i) =>
      i % 2
        ? part
        : part
            .replace(/\.+(?!\d)/g, (dots) => '\\bullet '.repeat(dots.length))
            .replace(/\\[A-Za-z]+|[A-Za-z]+/g, (w) => (w[0] === '\\' || /^[a-z]$/.test(w) ? w : `\\mathrm{${w}}`))
    )
    .join('');

/**
 * The inside of `\ce{…}` as plain LaTeX that looks as mhchem draws it: formulas with their numbers and charges, isotopes,
 * brackets, bonds, hydrates, reactions with their arrows, and the marks for a gas or a precipitate. What it doesn't know is
 * left as it stands.
 */
export const chemToTex = (s: string): string => {
  let out = '';
  let i = 0;
  // Is there something that a number, a charge or a script can hang on? And was a script the last thing?
  let atom = false;
  let sub = false;
  let sup = false;
  // Is the last name one in small letters or a command, after which a - is a hyphen? And the last superscript an oxidation number?
  let small = false;
  let roman = false;
  const next = (re: RegExp): RegExpExecArray | null => {
    const m = re.exec(s.slice(i));
    if (m) i += m[0].length;
    return m;
  };
  /** What a `_`, `^` or `{` takes: the braces that follow, or what `short` finds. */
  const taken = (short: RegExp): string => {
    const end = s[i] === '{' ? closing(s, i) : -1;
    if (end < 0) return next(short)?.[0] ?? '';
    const inner = s.slice(i + 1, end);
    i = end + 1;
    return inner;
  };
  /** A charge stands beside the number before it (SO₄²⁻); any other script above it. An x is a neutral site's × (Kröger and Vink). */
  const above = (what: string): void => {
    // Right behind another one it needs something of its own to hang on: KaTeX refuses Zn^{2+}^{+}, from \ce{Zn^{2+}+2e-}.
    out += `${(atom || sub) && !sup && !(sub && /[+-]/.test(what)) ? '' : '{}'}^{${what === 'x' ? '\\times ' : script(what)}}`;
    sup = true;
    roman = /^[IVX]+$/.test(what);
  };
  const below = (what: string): void => {
    out += `${(atom || sup) && !sub ? '' : '{}'}_{${what}}`; // Pna2_1 has two numbers one after the other
    sub = true;
  };
  while (i < s.length) {
    let m: RegExpExecArray | null;
    const [wasSub, wasSup] = [sub, sup];
    if ((m = next(/^\s*(<=>>|<<=>|<=>|<-->|<->|->|<-)(?:\[([^\]]*)\])?(?:\[([^\]]*)\])?\s*/))) {
      const [alone, labelled] = ARROWS[m[1]];
      // The braces inside: KaTeX takes away the first and the last of a label like `{-}\mathrm{…}`.
      out += m[2] || m[3] ? ` \\${labelled}[{${chemToTex(m[3] ?? '')}}]{${chemToTex(m[2] ?? '')}} ` : ` \\${alone} `;
      atom = false;
    } else if ((m = next(/^\s+(?:([\^v])(?=[\s,;)\]}]|$)|\(([\^v])\))/))) out += (m[1] ?? m[2]) === 'v' ? '\\downarrow ' : '\\uparrow ';
    else if ((m = next(/^\s+([+=-])\s+/))) {
      out += ` ${m[1]} `;
      atom = false;
    } else if ((m = next(/^\s*\.{3}\s*/))) {
      out += /\s/.test(m[0]) ? '\\ldots ' : BONDS['...'];
      atom = false;
    } else if ((m = next(/^\s*[*.](?=\s*[\dA-Z(])\s*/))) {
      out += '\\cdot ';
      atom = false;
    } else if (small && next(/^-(?=[A-Za-z\d])/)) {
      out += '\\text{-}'; // α-Al2O3, p-type, sp^3-C
      atom = false;
    } else if (next(/^\s+/)) {
      out += '\\ ';
      atom = false;
    } else if ((m = next(/^\$([^$]*)\$/))) {
      out += `{${m[1]}}`;
      atom = small = true;
    } else if (next(/^\^/)) above(taken(small ? /^(?:\d+(?=-[A-Za-z\d])|\d*[+-]|\d+|['.]+|[A-Za-z]|\$[^$]*\$)/ : /^(?:\d*[+-]|\d+|['.]+|[A-Za-z]|\$[^$]*\$)/));
    else if (next(/^_/)) {
      const what = taken(/^(?:[+-]?\d+|[A-Za-z]|\$[^$]*\$)/);
      below(what === 'i' ? '\\mathrm{i}' : script(what)); // an interstitial's i stands upright, an x is slanted
    } else if (!atom && (m = next(/^\d+\/\d+(?=\))/))) out += m[0]; // (1/2)
    else if ((m = next(atom ? /^\d+\s*/ : /^\d+(?:\.\d+)?(?:\/\d+)?\s*/))) {
      const [over, under] = m[0].trim().split('/');
      const n = under ? `\\tfrac{${over}}{${under}}` : over;
      if (atom) {
        if (sup && roman) out += '{}'; // Fe^{III}2O4
        below(n);
        if (/\s$/.test(m[0])) i -= 1; // the space behind it still counts
      } else out += `${n}\\,`;
    } else if (!atom && (m = next(/^([a-z])(?=\s*[A-Z])\s*/))) out += `${m[1]}\\,`; // n H2O
    else if (!atom && (m = next(/^[a-z](?=-[A-Za-z])/))) {
      out += m[0]; // n-type, a-plane
      atom = small = true;
    } else if ((m = next(/^[A-Za-z]+/))) {
      out += `\\mathrm{${m[0]}}`;
      atom = true;
      small = /^[a-z]+$/.test(m[0]);
    } else if ((m = next(/^\\bond\{([^{}]*)\}/))) {
      out += BONDS[m[1]] ?? '{-}';
      atom = false;
    } else if ((m = next(/^[([]/))) {
      out += m[0];
      atom = false;
    } else if ((m = next(/^[)\]]/))) {
      out += m[0];
      atom = true;
    } else if (s[i] === '{' && closing(s, i) > 0) {
      // mhchem reads nothing into what stands between braces: {Zn3N2} has no low numbers.
      const inner = taken(/^/);
      if (!inner || /[\\$]/.test(inner)) out += `{${inner.replace(/\$/g, '')}}`;
      else out += /[_^]/.test(inner) ? `{\\mathrm{${inner.replace(/\s+/g, '\\ ')}}}` : `{\\text{${inner}}}`; // {Gluconic Acid}, {Zn-rich}
      atom = !!inner;
      small = false;
    } else if (atom && (m = next(CHARGE) ?? (small ? null : next(/^\++/)))) {
      above(m[0]);
      atom = false; // Fe3+2O4
    } else if (atom && (m = next(/^'+/))) out += `${sup ? '{}' : ''}${m[0]}`;
    else if ((m = next(/^[-–=#]/))) {
      out += m[0] === '#' ? '{\\equiv}' : `{${m[0].replace('–', '-')}}`;
      atom = false;
    } else if ((m = next(/^\\(?:[A-Za-z]+|.)/))) {
      out += m[0];
      const from = i;
      while (s[i] === '{' && closing(s, i) > 0) out += `{${taken(/^/)}}`;
      if (/[A-Za-z]$/.test(out)) out += ' ';
      atom = i === from; // the number behind \bar{1} counts nothing
      small = true;
    } else {
      out += s[i];
      i += 1;
      atom = false;
    }
    // A script counts for the very next one only.
    if (sub && wasSub) sub = false;
    if (sup && wasSup) sup = false;
  }
  return out;
};

/** Can't this stand in a group of its own? A column or a line of a table ends in it, or it has only one half of `\left…\right`. */
const reachesOut = (tex: string): boolean =>
  /(?:^|[^\\])&|\\\\/.test(tex) || tex.split(/\\left(?![A-Za-z])/).length !== tex.split(/\\right(?![A-Za-z])/).length;

/** The clozes of a formula (`{{c1::…}}`) between the braces they have in the text. Each is one piece, since it may be an index or a numerator. */
const clozes = (tex: string): string => {
  const m = /\{\{c\d+::/.exec(tex);
  const end = m ? closing(tex, m.index) : -1;
  if (!m || end < 0 || tex[end - 1] !== '}') return tex;
  const inner = clozes(tex.slice(m.index + m[0].length, end - 1));
  const drawn = `\\{\\{${inner}\\}\\}`;
  return `${tex.slice(0, m.index)}${reachesOut(inner) ? drawn : `{${drawn}}`}${clozes(tex.slice(end + 1))}`;
};

/** Each `\ce{…}` of a formula as plain LaTeX. */
const chemistry = (tex: string): string => {
  const m = /\\ce\s*(?=\{)/.exec(tex);
  const from = m ? m.index + m[0].length : -1;
  const end = m ? closing(tex, from) : -1;
  if (!m || end < 0) return tex;
  return `${tex.slice(0, m.index)}{${chemToTex(tex.slice(from + 1, end))}}${chemistry(tex.slice(end + 1))}`;
};

/** A formula of RemNote's as Zotero can draw it. The clozes first: one inside `\ce` is plain LaTeX in RemNote, too. */
export const texForZotero = (tex: string): string => chemistry(clozes(tex));
