//! Direct Rust HTML Island emitter for static Markdown runs.
//!
//! Scans the already-parsed top-level `Record` arena and compiles contiguous
//! static Markdown blocks (headings, paragraphs, rules, lists, blockquotes,
//! GFM tables, and optionally fenced code blocks) directly into sanitized,
//! chunked UTF-8 HTML fragments. Any block containing reactive syntax,
//! components, math, HTML tags, entities, images, footnotes, unsafe URLs, or
//! ambiguous inline Markdown cleanly falls back to a `ReactRange` so the host
//! projects and mounts only interactive islands.

use crate::parser::{Kind, Record};
use std::collections::{BTreeMap, BTreeSet};

pub const FLAG_INCLUDE_CODE: u32 = 1 << 0;
pub const FLAG_GFM: u32 = 1 << 1;
pub const FLAG_LOCALE_ZH: u32 = 1 << 2;
pub const FLAG_STATIC_MODE: u32 = 1 << 3;
pub const FLAG_USE_FORMS: u32 = 1 << 4;
pub const FLAG_MARKDOWN_BREAKS: u32 = 1 << 5;

pub const DESC_HTML_CHUNK: u32 = 0;
pub const DESC_REACT_RANGE: u32 = 1;

pub const META_HAS_NS: u32 = 1 << 24;
pub const META_HAS_CODE: u32 = 1 << 25;

pub const NS_SENTINEL: &str = "__RHM_NS__";

// Opening chunks near the viewport fold stay small so a giant chunk never
// straddles the fold and forces Blink to lay out dozens of off-screen tables.
const EARLY_CHUNK_COUNT: u32 = 4;
const EARLY_CHUNK_MAX_BLOCKS: u32 = 6;
const EARLY_CHUNK_MAX_HEIGHT: u32 = 600;
const EARLY_CHUNK_MAX_BYTES: usize = 5_000;

const LATER_CHUNK_MAX_BLOCKS: u32 = 20;
const LATER_CHUNK_MAX_BYTES: usize = 16_000;

#[repr(C)]
pub struct IslandDesc {
    pub kind: u32,
    /// `html_start` (byte offset into `island_html`) when `kind == 0`,
    /// or `rec_start` (record index) when `kind == 1`.
    pub a: u32,
    /// `html_len` (byte length) when `kind == 0`,
    /// or `rec_end` (exclusive record index) when `kind == 1`.
    pub b: u32,
    pub source_start: u32,
    pub source_end: u32,
    pub source_next: u32,
    pub block_count: u32,
    /// Low 24 bits: estimated CSS block height in px.
    /// Bit 24: chunk contains `__RHM_NS__` namespace tokens.
    /// Bit 25: chunk contains `data-rhm-island-code` code blocks.
    pub meta: u32,
}

#[inline]
fn ascii(unit: u16) -> u8 {
    u8::try_from(unit).unwrap_or(0xff)
}

#[inline]
fn is_space(unit: u16) -> bool {
    matches!(ascii(unit), b' ' | b'\t')
}

#[inline]
fn is_ascii_punct(b: u8) -> bool {
    matches!(
        b,
        b'!' | b'"'
            | b'#'
            | b'$'
            | b'%'
            | b'&'
            | b'\''
            | b'('
            | b')'
            | b'*'
            | b'+'
            | b','
            | b'-'
            | b'.'
            | b'/'
            | b':'
            | b';'
            | b'<'
            | b'='
            | b'>'
            | b'?'
            | b'@'
            | b'['
            | b'\\'
            | b']'
            | b'^'
            | b'_'
            | b'`'
            | b'{'
            | b'|'
            | b'}'
            | b'~'
    )
}

#[inline]
fn is_word_unit(unit: u16) -> bool {
    let b = ascii(unit);
    if b != 0xff {
        b.is_ascii_alphanumeric()
    } else {
        is_non_ascii_slug_letter(unit as u32)
    }
}

#[inline]
fn is_non_ascii_slug_letter(cp: u32) -> bool {
    matches!(
        cp,
        0x00C0..=0x00D6
            | 0x00D8..=0x00F6
            | 0x00F8..=0x024F
            | 0x0300..=0x036F
            | 0x0370..=0x052F
            | 0x3040..=0x30FF
            | 0x3400..=0x4DBF
            | 0x4E00..=0x9FFF
            | 0xAC00..=0xD7AF
            | 0xF900..=0xFAFF
            | 0xFF10..=0xFF19
            | 0xFF21..=0xFF3A
            | 0xFF41..=0xFF5A
    )
}

#[inline]
fn is_simple_space(ch: char) -> bool {
    matches!(ch, ' ' | '\t' | '\n' | '\r' | '\x0C' | '\u{00A0}' | '\u{3000}')
}

#[inline]
fn simple_lowercase(ch: char) -> char {
    let cp = ch as u32;
    if (b'A' as u32..=b'Z' as u32).contains(&cp)
        || (0x00C0..=0x00D6).contains(&cp)
        || (0x00D8..=0x00DE).contains(&cp)
        || (0xFF21..=0xFF3A).contains(&cp)
    {
        char::from_u32(cp + 32).unwrap_or(ch)
    } else {
        ch
    }
}

fn contains_subslice(haystack: &[u16], needle: &[u16]) -> bool {
    if needle.is_empty() || needle.len() > haystack.len() {
        return false;
    }
    haystack.windows(needle.len()).any(|w| w == needle)
}

fn push_escaped_byte(out: &mut Vec<u8>, b: u8) {
    match b {
        b'&' => out.extend_from_slice(b"&amp;"),
        b'<' => out.extend_from_slice(b"&lt;"),
        b'>' => out.extend_from_slice(b"&gt;"),
        b'"' => out.extend_from_slice(b"&quot;"),
        _ => out.push(b),
    }
}

fn push_escaped_utf16(out: &mut Vec<u8>, slice: &[u16]) {
    out.reserve(slice.len());
    let mut i = 0;
    let len = slice.len();
    while i < len {
        let u = slice[i];
        if u < 0x80 {
            push_escaped_byte(out, u as u8);
            i += 1;
        } else if u < 0x800 {
            out.push(0xC0 | ((u >> 6) as u8));
            out.push(0x80 | ((u & 0x3F) as u8));
            i += 1;
        } else if u < 0xD800 || u >= 0xE000 {
            out.push(0xE0 | ((u >> 12) as u8));
            out.push(0x80 | (((u >> 6) & 0x3F) as u8));
            out.push(0x80 | ((u & 0x3F) as u8));
            i += 1;
        } else {
            let mut buf = [0u8; 4];
            let end = (i + 2).min(len);
            for ch in char::decode_utf16(slice[i..end].iter().copied()) {
                let c = ch.unwrap_or('\u{FFFD}');
                out.extend_from_slice(c.encode_utf8(&mut buf).as_bytes());
            }
            i = end;
        }
    }
}

fn push_plain_utf16(plain: &mut String, slice: &[u16]) {
    for ch in char::decode_utf16(slice.iter().copied()) {
        plain.push(ch.unwrap_or('\u{FFFD}'));
    }
}

fn estimate_text_units(slice: &[u16]) -> u32 {
    let mut units: u32 = 0;
    for &u in slice {
        units += if u >= 0x2e80 { 2 } else { 1 };
    }
    units
}

fn estimate_paragraph_height(slice: &[u16]) -> u32 {
    let mut lines: u32 = 1;
    let mut line_units: u32 = 0;
    for &u in slice {
        if u == 10 {
            lines += 1;
            line_units = 0;
        } else {
            line_units += if u >= 0x2e80 { 2 } else { 1 };
            if line_units >= 64 {
                lines += 1;
                line_units = 0;
            }
        }
    }
    lines.saturating_mul(28).saturating_add(16)
}

/// Match `headingSlug` in `src/local/parsing/heading-anchors.ts` without
/// pulling Rust std's ~55 KB full Unicode case-folding tables into Wasm.
fn compute_base_slug(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut pending_space = false;
    let trimmed = text.trim_matches(is_simple_space);
    for ch in trimmed.chars() {
        let lc = simple_lowercase(ch);
        if is_simple_space(lc) {
            if !out.is_empty() {
                pending_space = true;
            }
        } else if lc.is_ascii_alphanumeric()
            || lc == '_'
            || lc == '-'
            || is_non_ascii_slug_letter(lc as u32)
        {
            if pending_space {
                out.push('-');
                pending_space = false;
            }
            out.push(lc);
        }
    }
    if out.is_empty() {
        out.push_str("section");
    }
    out
}

fn push_u32_decimal(out: &mut Vec<u8>, mut n: u32) {
    let mut buf = [0u8; 10];
    let mut i = buf.len();
    if n == 0 {
        out.push(b'0');
        return;
    }
    while n > 0 {
        i -= 1;
        buf[i] = b'0' + (n % 10) as u8;
        n /= 10;
    }
    out.extend_from_slice(&buf[i..]);
}

fn push_usize_str(out: &mut String, mut n: usize) {
    let mut buf = [0u8; 20];
    let mut i = buf.len();
    if n == 0 {
        out.push('0');
        return;
    }
    while n > 0 {
        i -= 1;
        buf[i] = b'0' + (n % 10) as u8;
        n /= 10;
    }
    for &b in &buf[i..] {
        out.push(b as char);
    }
}

#[derive(Default)]
struct SlugTracker {
    targets: BTreeSet<String>,
    next_suffix: BTreeMap<String, usize>,
    ordered: Vec<SlugEntry>,
}

struct SlugEntry {
    slug: String,
    heading: Option<IslandHeading>,
}

struct IslandHeading {
    depth: u8,
    start: u32,
    end: u32,
    title: String,
}

fn collapse_heading_title(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut prev_space = true;
    for ch in raw.chars() {
        if ch.is_whitespace() {
            if !prev_space {
                out.push(' ');
                prev_space = true;
            }
        } else {
            out.push(ch);
            prev_space = false;
        }
    }
    if out.ends_with(' ') {
        out.pop();
    }
    out
}

impl SlugTracker {
    fn claim(&mut self, base: &str) -> String {
        self.claim_with_heading(base, None)
    }

    fn claim_heading(&mut self, base: &str, depth: u8, start: u32, end: u32, plain: &str) -> String {
        let heading = IslandHeading {
            depth,
            start,
            end,
            title: collapse_heading_title(plain),
        };
        self.claim_with_heading(base, Some(heading))
    }

    fn claim_with_heading(&mut self, base: &str, heading: Option<IslandHeading>) -> String {
        let mut slug = base.to_string();
        let mut suffix = *self.next_suffix.get(base).unwrap_or(&0);
        while self.targets.contains(&slug) {
            suffix += 1;
            slug.clear();
            slug.push_str(base);
            slug.push('-');
            push_usize_str(&mut slug, suffix);
        }
        self.next_suffix.insert(base.to_string(), suffix);
        self.targets.insert(slug.clone());
        self.ordered.push(SlugEntry {
            slug: slug.clone(),
            heading,
        });
        slug
    }
}

fn possible_autolink(slice: &[u16]) -> bool {
    match ascii(slice[0]) {
        b':' => slice.len() >= 3 && slice[1] == 47 && slice[2] == 47,
        b'w' | b'W' => {
            slice.len() >= 4
                && slice[3] == 46
                && ascii(slice[1]).eq_ignore_ascii_case(&b'w')
                && ascii(slice[2]).eq_ignore_ascii_case(&b'w')
        }
        _ => false,
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum UrlKind {
    External,
    Hash,
    RelativeOrMailto,
}

fn validate_url(url: &[u16]) -> Option<UrlKind> {
    if url.is_empty() {
        return None;
    }
    for &u in url {
        if u <= 0x20 || u == 0x7f || u == b'<' as u16 || u == b'>' as u16 || u == b'"' as u16 {
            return None;
        }
    }
    if url[0] == b'#' as u16 {
        return Some(UrlKind::Hash);
    }
    if url[0] == b'/' as u16 {
        // Reject protocol-relative `//...` so safeUrl policy handles it.
        if url.get(1) == Some(&(b'/' as u16)) {
            return None;
        }
        return Some(UrlKind::RelativeOrMailto);
    }
    // Check scheme before first `/`, `?`, or `#`.
    let mut colon = None;
    for (idx, &u) in url.iter().enumerate() {
        let b = ascii(u);
        if b == b':' {
            colon = Some(idx);
            break;
        }
        if matches!(b, b'/' | b'?' | b'#') {
            break;
        }
    }
    let Some(c_idx) = colon else {
        return Some(UrlKind::RelativeOrMailto);
    };
    let scheme = &url[..c_idx];
    let eq_ci = |s: &[u16], target: &[u8]| -> bool {
        s.len() == target.len()
            && s.iter()
                .zip(target.iter())
                .all(|(&u, &t)| ascii(u).eq_ignore_ascii_case(&t))
    };
    if (eq_ci(scheme, b"http") || eq_ci(scheme, b"https"))
        && url.get(c_idx + 1) == Some(&(b'/' as u16))
        && url.get(c_idx + 2) == Some(&(b'/' as u16))
    {
        return Some(UrlKind::External);
    }
    if eq_ci(scheme, b"mailto") {
        return Some(UrlKind::RelativeOrMailto);
    }
    None
}

/// Find matching closing delimiter (1 or 2 identical ASCII bytes), skipping
/// inline code spans and backslash escapes. Returns index of the opening byte
/// of the closing delimiter.
fn find_closing_delim(slice: &[u16], from: usize, ch: u8, width: usize) -> Option<usize> {
    let mut i = from;
    let len = slice.len();
    while i < len {
        let b = ascii(slice[i]);
        if b == b'\\' && i + 1 < len {
            i += 2;
            continue;
        }
        if b == b'`' {
            let mut ticks = 0;
            while i + ticks < len && slice[i + ticks] == 96 {
                ticks += 1;
            }
            i += ticks;
            // Skip until matching backtick run
            let mut closed = false;
            while i < len {
                if slice[i] == 96 {
                    let mut close_ticks = 0;
                    while i + close_ticks < len && slice[i + close_ticks] == 96 {
                        close_ticks += 1;
                    }
                    i += close_ticks;
                    if close_ticks == ticks {
                        closed = true;
                        break;
                    }
                } else {
                    i += 1;
                }
            }
            if !closed {
                return None;
            }
            continue;
        }
        if b == ch {
            let mut run = 0;
            while i + run < len && ascii(slice[i + run]) == ch {
                run += 1;
            }
            if run == width {
                // Closing delimiter must not be preceded by whitespace.
                if i > from && !matches!(ascii(slice[i - 1]), b' ' | b'\t' | b'\r' | b'\n') {
                    // For `_`, also require not followed by a word char.
                    if ch != b'_' || i + width >= len || !is_word_unit(slice[i + width]) {
                        return Some(i);
                    }
                }
            } else if run > width {
                // Ambiguous nested/triple run like `***` -> bail out safely.
                return None;
            }
            i += run;
            continue;
        }
        i += 1;
    }
    None
}

fn emit_inline_html(
    slice: &[u16],
    out: &mut Vec<u8>,
    mut plain: Option<&mut String>,
    gfm: bool,
    markdown_breaks: bool,
    has_ns: &mut bool,
    known_slugs: Option<&BTreeSet<String>>,
    depth: u8,
) -> Result<(), ()> {
    if depth > 8 {
        return Err(());
    }
    let len = slice.len();
    let mut i = 0;
    while i < len {
        let u = slice[i];
        let b = ascii(u);
        match b {
            0 | b'$' | b'@' => return Err(()),
            b'<' => {
                // `<` followed by ASCII letter, `/`, `!`, or `?` may be an HTML tag,
                // component, comment, or autolink -> bail out to React.
                // Bare `<` (e.g. `n < 100`, `a <= b`) is always literal text.
                let next = slice.get(i + 1).copied().map(ascii).unwrap_or(0);
                if next.is_ascii_alphabetic() || matches!(next, b'/' | b'!' | b'?') {
                    return Err(());
                }
                out.extend_from_slice(b"&lt;");
                if let Some(p) = plain.as_deref_mut() {
                    p.push('<');
                }
                i += 1;
            }
            b'&' => {
                // `&` followed by ASCII letter or `#` may be a named/numeric HTML entity -> bail.
                // Bare `&` (e.g. `A & B`, `6 & 3`) is always literal text.
                let next = slice.get(i + 1).copied().map(ascii).unwrap_or(0);
                if next.is_ascii_alphabetic() || next == b'#' {
                    return Err(());
                }
                out.extend_from_slice(b"&amp;");
                if let Some(p) = plain.as_deref_mut() {
                    p.push('&');
                }
                i += 1;
            }
            b'{' if i + 1 < len && slice[i + 1] == 123 => return Err(()),
            b'!' if i + 1 < len && slice[i + 1] == 91 => return Err(()),
            b':' | b'w' | b'W' if possible_autolink(&slice[i..]) => return Err(()),
            b'\\' => {
                if i + 1 < len {
                    let next = slice[i + 1];
                    let nb = ascii(next);
                    if nb == b'\n' || (nb == b'\r' && i + 2 < len && slice[i + 2] == 10) {
                        out.extend_from_slice(b"<br>");
                        if let Some(p) = plain.as_deref_mut() {
                            p.push(' ');
                        }
                        i += if nb == b'\r' { 3 } else { 2 };
                        continue;
                    }
                    if is_ascii_punct(nb) {
                        push_escaped_byte(out, nb);
                        if let Some(p) = plain.as_deref_mut() {
                            p.push(nb as char);
                        }
                        i += 2;
                        continue;
                    }
                }
                out.push(b'\\');
                if let Some(p) = plain.as_deref_mut() {
                    p.push('\\');
                }
                i += 1;
            }
            b'`' => {
                let mut ticks = 0;
                while i + ticks < len && slice[i + ticks] == 96 {
                    ticks += 1;
                }
                let content_start = i + ticks;
                let mut j = content_start;
                let mut close_start = None;
                while j < len {
                    if slice[j] == 96 {
                        let mut ct = 0;
                        while j + ct < len && slice[j + ct] == 96 {
                            ct += 1;
                        }
                        if ct == ticks {
                            close_start = Some(j);
                            break;
                        }
                        j += ct;
                    } else {
                        j += 1;
                    }
                }
                let Some(c_end) = close_start else {
                    return Err(());
                };
                let mut inner = &slice[content_start..c_end];
                // CommonMark: if line endings inside code span, convert to space;
                // bail if `\r`/`\n` inside code span? Easy to normalize directly!
                let mut normalized: Vec<u16> = Vec::new();
                let has_nl = inner.iter().any(|&c| c == 10 || c == 13);
                if has_nl {
                    normalized.reserve(inner.len());
                    let mut k = 0;
                    while k < inner.len() {
                        if inner[k] == 13 && k + 1 < inner.len() && inner[k + 1] == 10 {
                            normalized.push(32);
                            k += 2;
                        } else if inner[k] == 10 || inner[k] == 13 {
                            normalized.push(32);
                            k += 1;
                        } else {
                            normalized.push(inner[k]);
                            k += 1;
                        }
                    }
                    inner = &normalized;
                }
                if inner.len() >= 2
                    && inner[0] == 32
                    && inner[inner.len() - 1] == 32
                    && inner.iter().any(|&c| c != 32)
                {
                    inner = &inner[1..inner.len() - 1];
                }
                out.extend_from_slice(b"<code class=\"md-inline-code\">");
                push_escaped_utf16(out, inner);
                out.extend_from_slice(b"</code>");
                if let Some(p) = plain.as_deref_mut() {
                    push_plain_utf16(p, inner);
                }
                i = c_end + ticks;
            }
            b'*' => {
                let mut run = 0;
                while i + run < len && slice[i + run] == 42 {
                    run += 1;
                }
                if run > 2 {
                    return Err(());
                }
                if i + run >= len || matches!(ascii(slice[i + run]), b' ' | b'\t' | b'\r' | b'\n') {
                    // Not left-flanking: bail to remark if ambiguous or emit literal `*` if space-surrounded.
                    if run == 1 && (i == 0 || matches!(ascii(slice[i - 1]), b' ' | b'\t')) {
                        out.push(b'*');
                        if let Some(p) = plain.as_deref_mut() {
                            p.push('*');
                        }
                        i += 1;
                        continue;
                    }
                    return Err(());
                }
                let Some(close) = find_closing_delim(slice, i + run, b'*', run) else {
                    return Err(());
                };
                let (open_tag, close_tag): (&[u8], &[u8]) = if run == 2 {
                    (b"<strong>", b"</strong>")
                } else {
                    (b"<em>", b"</em>")
                };
                out.extend_from_slice(open_tag);
                emit_inline_html(
                    &slice[i + run..close],
                    out,
                    plain.as_deref_mut(),
                    gfm,
                    markdown_breaks,
                    has_ns,
                    known_slugs,
                    depth + 1,
                )?;
                out.extend_from_slice(close_tag);
                i = close + run;
            }
            b'_' => {
                let mut run = 0;
                while i + run < len && slice[i + run] == 95 {
                    run += 1;
                }
                // Intraword underscore (e.g. `foo_bar_baz`): always literal!
                let prev_word = i > 0 && is_word_unit(slice[i - 1]);
                let next_word = i + run < len && is_word_unit(slice[i + run]);
                if prev_word && next_word {
                    for _ in 0..run {
                        out.push(b'_');
                        if let Some(p) = plain.as_deref_mut() {
                            p.push('_');
                        }
                    }
                    i += run;
                    continue;
                }
                if run > 2 || prev_word {
                    return Err(());
                }
                if i + run >= len || matches!(ascii(slice[i + run]), b' ' | b'\t' | b'\r' | b'\n') {
                    return Err(());
                }
                let Some(close) = find_closing_delim(slice, i + run, b'_', run) else {
                    return Err(());
                };
                let (open_tag, close_tag): (&[u8], &[u8]) = if run == 2 {
                    (b"<strong>", b"</strong>")
                } else {
                    (b"<em>", b"</em>")
                };
                out.extend_from_slice(open_tag);
                emit_inline_html(
                    &slice[i + run..close],
                    out,
                    plain.as_deref_mut(),
                    gfm,
                    markdown_breaks,
                    has_ns,
                    known_slugs,
                    depth + 1,
                )?;
                out.extend_from_slice(close_tag);
                i = close + run;
            }
            b'~' => {
                let mut run = 0;
                while i + run < len && slice[i + run] == 126 {
                    run += 1;
                }
                if !gfm || run == 1 {
                    for _ in 0..run {
                        out.push(b'~');
                        if let Some(p) = plain.as_deref_mut() {
                            p.push('~');
                        }
                    }
                    i += run;
                    continue;
                }
                if run != 2
                    || i + 2 >= len
                    || matches!(ascii(slice[i + 2]), b' ' | b'\t' | b'\r' | b'\n')
                {
                    return Err(());
                }
                let Some(close) = find_closing_delim(slice, i + 2, b'~', 2) else {
                    return Err(());
                };
                out.extend_from_slice(b"<del>");
                emit_inline_html(
                    &slice[i + 2..close],
                    out,
                    plain.as_deref_mut(),
                    gfm,
                    markdown_breaks,
                    has_ns,
                    known_slugs,
                    depth + 1,
                )?;
                out.extend_from_slice(b"</del>");
                i = close + 2;
            }
            b'[' => {
                if i + 1 < len && slice[i + 1] == 94 {
                    // Footnote reference `[^...]`
                    return Err(());
                }
                // Scan label up to unescaped `]`, rejecting nested `[`.
                let label_start = i + 1;
                let mut j = label_start;
                let mut label_end = None;
                while j < len {
                    let cj = ascii(slice[j]);
                    if cj == b'\\' && j + 1 < len {
                        j += 2;
                        continue;
                    }
                    if cj == b'`' {
                        let mut ticks = 0;
                        while j + ticks < len && slice[j + ticks] == 96 {
                            ticks += 1;
                        }
                        j += ticks;
                        while j < len {
                            if slice[j] == 96 {
                                let mut ct = 0;
                                while j + ct < len && slice[j + ct] == 96 {
                                    ct += 1;
                                }
                                j += ct;
                                if ct == ticks {
                                    break;
                                }
                            } else {
                                j += 1;
                            }
                        }
                        continue;
                    }
                    if cj == b'[' {
                        return Err(());
                    }
                    if cj == b']' {
                        label_end = Some(j);
                        break;
                    }
                    j += 1;
                }
                let Some(l_end) = label_end else {
                    // Unmatched `[` is literal text.
                    out.push(b'[');
                    if let Some(p) = plain.as_deref_mut() {
                        p.push('[');
                    }
                    i += 1;
                    continue;
                };
                if l_end + 1 < len && slice[l_end + 1] == 91 {
                    // Reference-style link `[a][b]` -> bail
                    return Err(());
                }
                if l_end + 1 >= len || slice[l_end + 1] != 40 {
                    // Not a link (`[text]` without `(`): emit literal `[` and continue.
                    out.push(b'[');
                    if let Some(p) = plain.as_deref_mut() {
                        p.push('[');
                    }
                    i += 1;
                    continue;
                }
                // Parse `(dest)` without nested parens or title complexity.
                let dest_start = l_end + 2;
                let mut k = dest_start;
                while k < len && slice[k] != 41 {
                    if matches!(ascii(slice[k]), b'(' | b'\\' | b'"' | b'\'' | b'\r' | b'\n') {
                        return Err(());
                    }
                    k += 1;
                }
                if k >= len {
                    return Err(());
                }
                let mut u_start = dest_start;
                let mut u_end = k;
                while u_start < u_end && is_space(slice[u_start]) {
                    u_start += 1;
                }
                while u_end > u_start && is_space(slice[u_end - 1]) {
                    u_end -= 1;
                }
                let url = &slice[u_start..u_end];
                let Some(url_kind) = validate_url(url) else {
                    return Err(());
                };
                if url_kind == UrlKind::Hash {
                    let Some(slug_set) = known_slugs else {
                        return Err(());
                    };
                    let mut frag = String::with_capacity(url.len());
                    push_plain_utf16(&mut frag, &url[1..]);
                    // If the fragment contains `%` (percent-encoded), bail to JS `decodeURIComponent`.
                    if frag.contains('%') {
                        return Err(());
                    }
                    out.extend_from_slice(b"<a href=\"#");
                    if slug_set.contains(&frag) {
                        out.extend_from_slice(NS_SENTINEL.as_bytes());
                        *has_ns = true;
                    }
                    push_escaped_utf16(out, &url[1..]);
                    out.extend_from_slice(b"\">");
                } else {
                    out.extend_from_slice(b"<a href=\"");
                    push_escaped_utf16(out, url);
                    if url_kind == UrlKind::External {
                        out.extend_from_slice(b"\" target=\"_blank\" rel=\"noopener noreferrer\">");
                    } else {
                        out.extend_from_slice(b"\">");
                    }
                }
                emit_inline_html(
                    &slice[label_start..l_end],
                    out,
                    plain.as_deref_mut(),
                    gfm,
                    markdown_breaks,
                    has_ns,
                    known_slugs,
                    depth + 1,
                )?;
                out.extend_from_slice(b"</a>");
                i = k + 1;
            }
            b'\r' | b'\n' => {
                let next_i = if b == b'\r' && i + 1 < len && slice[i + 1] == 10 {
                    i + 2
                } else {
                    i + 1
                };
                // Check for 2+ trailing spaces before line break -> hard `<br>`.
                let mut trailing_spaces = 0;
                while trailing_spaces < out.len()
                    && out[out.len() - 1 - trailing_spaces] == b' '
                {
                    trailing_spaces += 1;
                }
                if trailing_spaces >= 2 || markdown_breaks {
                    if trailing_spaces >= 2 {
                        let new_len = out.len() - trailing_spaces;
                        out.truncate(new_len);
                    }
                    out.extend_from_slice(b"<br>");
                } else {
                    out.push(b'\n');
                }
                if let Some(p) = plain.as_deref_mut() {
                    p.push(' ');
                }
                i = next_i;
            }
            _ => {
                // Fast bulk copy of plain non-special run.
                let start = i;
                i += 1;
                while i < len {
                    let c = ascii(slice[i]);
                    if matches!(
                        c,
                        0 | b'<'
                            | b'&'
                            | b'$'
                            | b'@'
                            | b'{'
                            | b'!'
                            | b':'
                            | b'w'
                            | b'W'
                            | b'\\'
                            | b'`'
                            | b'*'
                            | b'_'
                            | b'~'
                            | b'['
                            | b'\r'
                            | b'\n'
                    ) {
                        break;
                    }
                    i += 1;
                }
                push_escaped_utf16(out, &slice[start..i]);
                if let Some(p) = plain.as_deref_mut() {
                    push_plain_utf16(p, &slice[start..i]);
                }
            }
        }
    }
    Ok(())
}

fn safe_lang_class(lang: &[u16]) -> bool {
    if lang.is_empty() {
        return false;
    }
    let first = ascii(lang[0]);
    if !(first.is_ascii_lowercase() || first.is_ascii_digit()) {
        return false;
    }
    lang.iter().all(|&u| {
        let b = ascii(u);
        b.is_ascii_lowercase()
            || b.is_ascii_digit()
            || matches!(b, b'+' | b'#' | b'.' | b'_' | b'-')
    })
}

fn emit_code_block(
    source: &[u16],
    rec: &Record,
    out: &mut Vec<u8>,
    locale_zh: bool,
    static_mode: bool,
) -> u32 {
    // Extract info string from `rec.argument` up to end of opening line.
    let info_start = rec.argument as usize;
    let mut info_end = info_start;
    let body_start = rec.body_start as usize;
    while info_end < body_start && !matches!(source[info_end], 10 | 13) {
        info_end += 1;
    }
    let mut l_start = info_start;
    while l_start < info_end && is_space(source[l_start]) {
        l_start += 1;
    }
    let mut l_end = l_start;
    while l_end < info_end && !is_space(source[l_end]) {
        l_end += 1;
    }
    let raw_lang = &source[l_start..l_end];
    let mut norm_lang: Vec<u16> = Vec::with_capacity(raw_lang.len());
    for &u in raw_lang {
        let b = ascii(u);
        if b.is_ascii_uppercase() {
            norm_lang.push((b + 32) as u16);
        } else {
            norm_lang.push(u);
        }
    }
    let has_safe_lang = safe_lang_class(&norm_lang);

    let body = &source[body_start..rec.body_end as usize];
    let line_count = body.iter().filter(|&&c| c == 10).count() as u32 + 1;

    out.extend_from_slice(b"<div class=\"md-code-block\" data-code-mode=\"");
    out.extend_from_slice(if static_mode { b"static" } else { b"interactive" });
    out.extend_from_slice(b"\" data-rhm-island-code=\"1\"");
    if has_safe_lang {
        out.extend_from_slice(b" data-rhm-lang=\"");
        push_escaped_utf16(out, &norm_lang);
        out.push(b'"');
    }
    out.extend_from_slice(b"><div class=\"md-code-block-toolbar\"><span class=\"md-code-block-language\">");
    if !raw_lang.is_empty() {
        push_escaped_utf16(out, raw_lang);
    } else if locale_zh {
        out.extend_from_slice("文本".as_bytes());
    } else {
        out.extend_from_slice(b"Text");
    }
    out.extend_from_slice(b"</span>");
    if !static_mode {
        out.extend_from_slice(
            b"<span class=\"md-code-block-feedback\" data-state=\"idle\" role=\"status\" aria-live=\"polite\"><span class=\"md-code-block-feedback-text\"></span></span>",
        );
        out.extend_from_slice(
            b"<button type=\"button\" class=\"md-code-block-copy\" data-rhm-appearance=\"custom\" data-copy-state=\"idle\" aria-label=\"",
        );
        if locale_zh {
            out.extend_from_slice("复制代码".as_bytes());
        } else {
            out.extend_from_slice(b"Copy code");
        }
        out.extend_from_slice(
            b"\"><span class=\"md-code-block-copy-icon\" aria-hidden=\"true\"><svg viewBox=\"0 0 24 24\" width=\"15\" height=\"15\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.75\" stroke-linecap=\"round\" stroke-linejoin=\"round\" focusable=\"false\"><rect x=\"9\" y=\"9\" width=\"11\" height=\"11\" rx=\"2\"></rect><path d=\"M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1\"></path></svg></span>",
        );
        if locale_zh {
            out.extend_from_slice("复制".as_bytes());
        } else {
            out.extend_from_slice(b"Copy");
        }
        out.extend_from_slice(b"</button>");
    }
    out.extend_from_slice(b"</div><pre class=\"md-code\"><code");
    if has_safe_lang {
        out.extend_from_slice(b" class=\"language-");
        push_escaped_utf16(out, &norm_lang);
        out.push(b'"');
    }
    out.push(b'>');
    push_escaped_utf16(out, body);
    out.extend_from_slice(b"</code></pre></div>");

    line_count.saturating_mul(22).saturating_add(64)
}

fn emit_table(
    source: &[u16],
    records: &[Record],
    owner: usize,
    out: &mut Vec<u8>,
    gfm: bool,
    has_ns: &mut bool,
    known_slugs: Option<&BTreeSet<String>>,
) -> Result<(usize, u32), ()> {
    if !gfm {
        return Err(());
    }
    let table_rec = &records[owner];
    let cols = table_rec.argument as usize;
    if cols == 0 {
        return Err(());
    }
    let mut cursor = owner + 1;
    // Collect cells belonging to this table (all consecutive Kind::Cell records
    // within table_rec.end).
    let table_end = table_rec.end;
    let mut cell_end = cursor;
    while cell_end < records.len()
        && records[cell_end].kind == Kind::Cell
        && records[cell_end].start < table_end
    {
        cell_end += 1;
    }
    let total_cells = cell_end - cursor;
    if total_cells < cols * 2 || total_cells % cols != 0 {
        return Err(());
    }
    let total_rows = total_cells / cols;
    // Row 0 is header, row 1 is delimiter (alignments), rows 2.. are body.
    let mut aligns: Vec<u32> = Vec::with_capacity(cols);
    for c in 0..cols {
        aligns.push(records[cursor + cols + c].argument);
    }

    let align_style = |a: u32| -> &'static [u8] {
        match a {
            1 => b" style=\"text-align:left\"",
            2 => b" style=\"text-align:right\"",
            3 => b" style=\"text-align:center\"",
            _ => b"",
        }
    };

    out.extend_from_slice(b"<div class=\"md-table-scroll\"><table class=\"md-table\"><thead><tr>");
    for c in 0..cols {
        let cell = &records[cursor + c];
        out.extend_from_slice(b"<th");
        out.extend_from_slice(align_style(aligns[c]));
        out.push(b'>');
        emit_table_cell(source, cell, out, gfm, has_ns, known_slugs)?;
        out.extend_from_slice(b"</th>");
    }
    out.extend_from_slice(b"</tr></thead>");

    if total_rows > 2 {
        out.extend_from_slice(b"<tbody>");
        for r in 2..total_rows {
            out.extend_from_slice(b"<tr>");
            let row_base = cursor + r * cols;
            for c in 0..cols {
                let cell = &records[row_base + c];
                out.extend_from_slice(b"<td");
                out.extend_from_slice(align_style(aligns[c]));
                out.push(b'>');
                emit_table_cell(source, cell, out, gfm, has_ns, known_slugs)?;
                out.extend_from_slice(b"</td>");
            }
            out.extend_from_slice(b"</tr>");
        }
        out.extend_from_slice(b"</tbody>");
    }
    out.extend_from_slice(b"</table></div>");
    cursor = cell_end;
    let est_height = ((total_rows - 1) as u32).saturating_mul(38).saturating_add(32);
    Ok((cursor, est_height))
}

fn emit_table_cell(
    source: &[u16],
    cell: &Record,
    out: &mut Vec<u8>,
    gfm: bool,
    has_ns: &mut bool,
    known_slugs: Option<&BTreeSet<String>>,
) -> Result<(), ()> {
    let slice = &source[cell.body_start as usize..cell.body_end as usize];
    match cell.argument {
        6 => Err(()), // Complete interpolation -> must go to React
        4 => {
            // Pre-verified literal text
            push_escaped_utf16(out, slice);
            Ok(())
        }
        5 => {
            // Pre-verified single inline code span
            out.extend_from_slice(b"<code class=\"md-inline-code\">");
            push_escaped_utf16(out, &slice[1..slice.len() - 1]);
            out.extend_from_slice(b"</code>");
            Ok(())
        }
        _ => emit_inline_html(slice, out, None, gfm, false, has_ns, known_slugs, 0),
    }
}

fn parse_ordered_start(source: &[u16], rec: &Record) -> Option<u32> {
    let start = rec.body_start as usize;
    let end = rec.end as usize;
    let slice = &source[start..end];
    let digits = slice
        .iter()
        .take_while(|&&c| ascii(c).is_ascii_digit())
        .count();
    if digits == 0 || digits > 9 {
        return None;
    }
    let mut n: u32 = 0;
    for &u in &slice[..digits] {
        n = n.saturating_mul(10).saturating_add((u - 48) as u32);
    }
    Some(n)
}

fn emit_list(
    source: &[u16],
    records: &[Record],
    owner: usize,
    out: &mut Vec<u8>,
    gfm: bool,
    markdown_breaks: bool,
    has_ns: &mut bool,
    known_slugs: Option<&BTreeSet<String>>,
) -> Result<(usize, u32), ()> {
    let list_rec = &records[owner];
    let count = list_rec.argument as usize;
    let end_idx = owner + 1 + count;
    if end_idx > records.len() {
        return Err(());
    }
    let ordered_start = parse_ordered_start(source, list_rec);
    if let Some(start_num) = ordered_start {
        out.extend_from_slice(b"<ol start=\"");
        push_u32_decimal(out, start_num);
        out.extend_from_slice(b"\" class=\"md-list\">");
    } else {
        out.extend_from_slice(b"<ul class=\"md-list\">");
    }

    let mut i = owner + 1;
    let mut est_height: u32 = 16;
    while i < end_idx {
        let item = &records[i];
        if item.kind != Kind::Item {
            return Err(());
        }
        // Task list checkboxes (`checked != 0`) stay on React path for localized ARIA/mode parity.
        if item.argument != 0 {
            return Err(());
        }
        out.extend_from_slice(b"<li class=\"md-list-item\"><p>");
        let body = &source[item.body_start as usize..item.body_end as usize];
        emit_inline_html(body, out, None, gfm, markdown_breaks, has_ns, known_slugs, 0)?;
        out.extend_from_slice(b"</p>");
        est_height = est_height.saturating_add(estimate_paragraph_height(body));
        i += 1;
        while i < end_idx && records[i].kind == Kind::List {
            let (next_i, sub_h) = emit_list(source, records, i, out, gfm, markdown_breaks, has_ns, known_slugs)?;
            est_height = est_height.saturating_add(sub_h);
            i = next_i;
        }
        out.extend_from_slice(b"</li>");
    }

    if ordered_start.is_some() {
        out.extend_from_slice(b"</ol>");
    } else {
        out.extend_from_slice(b"</ul>");
    }
    Ok((end_idx, est_height))
}

fn emit_quote(
    source: &[u16],
    records: &[Record],
    owner: usize,
    out: &mut Vec<u8>,
    gfm: bool,
    markdown_breaks: bool,
    has_ns: &mut bool,
    known_slugs: Option<&BTreeSet<String>>,
) -> Result<(usize, u32), ()> {
    let quote_rec = &records[owner];
    let count = quote_rec.argument as usize;
    let end_idx = owner + 1 + count;
    if count == 0 || end_idx > records.len() {
        return Err(());
    }
    let depth = records[owner + 1].argument as usize;
    if depth == 0 || depth > 16 {
        return Err(());
    }
    for _ in 0..depth {
        out.extend_from_slice(b"<blockquote>");
    }
    out.extend_from_slice(b"<p>");
    let mut est_height: u32 = 24;
    for idx in (owner + 1)..end_idx {
        let item = &records[idx];
        if item.kind != Kind::Item || item.argument as usize != depth {
            return Err(());
        }
        if idx > owner + 1 {
            if markdown_breaks {
                out.extend_from_slice(b"<br>");
            } else {
                out.push(b'\n');
            }
        }
        let body = &source[item.body_start as usize..item.body_end as usize];
        emit_inline_html(body, out, None, gfm, markdown_breaks, has_ns, known_slugs, 0)?;
        est_height = est_height.saturating_add(estimate_paragraph_height(body));
    }
    out.extend_from_slice(b"</p>");
    for _ in 0..depth {
        out.extend_from_slice(b"</blockquote>");
    }
    Ok((end_idx, est_height))
}

fn tag_record_span(records: &[Record], idx: usize) -> usize {
    let rec = &records[idx];
    let arg = rec.argument;
    if arg == 0 {
        return idx + 1;
    }
    let attr_count = ((arg >> 22) & 0x1ff) as usize;
    let mut next = idx + attr_count.max(1);
    if (arg & (1 << 31)) != 0 && next < records.len() {
        // Paired inline text record + any following interpolations.
        next += 1;
        while next < records.len() && records[next].kind == Kind::Interpolation {
            next += 1;
        }
    }
    next
}

fn tag_name_slice<'a>(source: &'a [u16], rec: &Record) -> Option<(&'a [u16], bool, bool)> {
    let arg = rec.argument;
    if arg != 0 {
        let closing = (arg & (1 << 20)) != 0;
        let empty = (arg & (1 << 21)) != 0;
        let name = &source[rec.body_start as usize..rec.body_end as usize];
        return Some((name, closing, empty));
    }
    // Fallback lightweight tag header check when scan_tag didn't decode it.
    let s = &source[rec.start as usize..rec.end as usize];
    if s.len() < 3 || s[0] != 60 {
        return None;
    }
    let closing = s[1] == 47;
    let from = if closing { 2 } else { 1 };
    let mut end = from;
    while end < s.len() {
        let b = ascii(s[end]);
        if b.is_ascii_alphanumeric() || b == b'-' {
            end += 1;
        } else {
            break;
        }
    }
    if end == from {
        return None;
    }
    let empty = !closing && s.len() >= 2 && s[s.len() - 1] == 62 && s[s.len() - 2] == 47;
    Some((&s[from..end], closing, empty))
}

struct ChunkBuilder<'a> {
    descs: &'a mut Vec<IslandDesc>,
    html: &'a mut Vec<u8>,
    active: bool,
    html_start: usize,
    source_start: u32,
    source_end: u32,
    source_next: u32,
    block_count: u32,
    est_height: u32,
    has_ns: bool,
    has_code: bool,
    emitted_chunks: u32,
}

impl<'a> ChunkBuilder<'a> {
    fn new(descs: &'a mut Vec<IslandDesc>, html: &'a mut Vec<u8>) -> Self {
        Self {
            descs,
            html,
            active: false,
            html_start: 0,
            source_start: 0,
            source_end: 0,
            source_next: 0,
            block_count: 0,
            est_height: 0,
            has_ns: false,
            has_code: false,
            emitted_chunks: 0,
        }
    }

    fn flush(&mut self) {
        if !self.active {
            return;
        }
        let html_len = self.html.len() - self.html_start;
        let mut meta = self.est_height.min(0x00ff_ffff);
        if self.has_ns {
            meta |= META_HAS_NS;
        }
        if self.has_code {
            meta |= META_HAS_CODE;
        }
        self.descs.push(IslandDesc {
            kind: DESC_HTML_CHUNK,
            a: self.html_start as u32,
            b: html_len as u32,
            source_start: self.source_start,
            source_end: self.source_end,
            source_next: self.source_next,
            block_count: self.block_count,
            meta,
        });
        self.active = false;
        self.emitted_chunks += 1;
    }

    fn extend_blank(&mut self, next: u32) {
        if self.active {
            self.source_next = next;
        }
    }

    fn push_block(
        &mut self,
        start: u32,
        end: u32,
        next: u32,
        block_html: &[u8],
        est_height: u32,
        has_ns: bool,
        has_code: bool,
    ) {
        if !self.active {
            self.active = true;
            self.html_start = self.html.len();
            self.source_start = start;
            self.block_count = 0;
            self.est_height = 0;
            self.has_ns = false;
            self.has_code = false;
        }
        self.html.extend_from_slice(block_html);
        self.source_end = end;
        self.source_next = next;
        self.block_count += 1;
        self.est_height = self.est_height.saturating_add(est_height);
        self.has_ns |= has_ns;
        self.has_code |= has_code;

        let cur_bytes = self.html.len() - self.html_start;
        let should_flush = if self.emitted_chunks < EARLY_CHUNK_COUNT {
            self.block_count >= EARLY_CHUNK_MAX_BLOCKS
                || self.est_height >= EARLY_CHUNK_MAX_HEIGHT
                || cur_bytes >= EARLY_CHUNK_MAX_BYTES
        } else {
            self.block_count >= LATER_CHUNK_MAX_BLOCKS || cur_bytes >= LATER_CHUNK_MAX_BYTES
        };
        if should_flush {
            self.flush();
        }
    }
}

#[derive(Default)]
struct ReactSpan {
    active: bool,
    rec_start: u32,
    source_start: u32,
    source_end: u32,
    source_next: u32,
    blocks: u32,
}

impl ReactSpan {
    fn push(
        &mut self,
        builder: &mut ChunkBuilder<'_>,
        rec_start: usize,
        s_start: u32,
        s_end: u32,
        s_next: u32,
    ) {
        builder.flush();
        if !self.active {
            self.active = true;
            self.rec_start = rec_start as u32;
            self.source_start = s_start;
            self.blocks = 0;
        }
        self.source_end = s_end;
        self.source_next = s_next;
        self.blocks += 1;
    }

    fn flush(&mut self, builder: &mut ChunkBuilder<'_>, rec_end: usize) {
        if self.active {
            builder.descs.push(IslandDesc {
                kind: DESC_REACT_RANGE,
                a: self.rec_start,
                b: rec_end as u32,
                source_start: self.source_start,
                source_end: self.source_end,
                source_next: self.source_next,
                block_count: self.blocks,
                meta: 0,
            });
            self.active = false;
        }
    }
}

pub fn build(
    source: &[u16],
    records: &[Record],
    forms: &[u8],
    flags: u32,
    descs: &mut Vec<IslandDesc>,
    html_out: &mut Vec<u8>,
    slugs_out: &mut Vec<u8>,
) -> i32 {
    descs.clear();
    html_out.clear();
    slugs_out.clear();

    if records.is_empty() {
        return 0;
    }

    // Reject documents with link definitions, footnotes, or namespace sentinel collision.
    let sentinel_u16: Vec<u16> = NS_SENTINEL.encode_utf16().collect();
    if contains_subslice(source, &[91, 94]) || contains_subslice(source, &sentinel_u16) {
        return -1;
    }
    for rec in records {
        if rec.kind == Kind::Definition {
            return -1;
        }
    }

    let include_code = (flags & FLAG_INCLUDE_CODE) != 0;
    let gfm = (flags & FLAG_GFM) != 0;
    let locale_zh = (flags & FLAG_LOCALE_ZH) != 0;
    let static_mode = (flags & FLAG_STATIC_MODE) != 0;
    let use_forms = (flags & FLAG_USE_FORMS) != 0 && forms.len() == records.len();
    let markdown_breaks = (flags & FLAG_MARKDOWN_BREAKS) != 0;

    // Also collect any tag name that appears with a closing tag `</name>` so
    // nested sub-tags not in the top-level component registry (or when forms
    // are not supplied) still balance accurately.
    let mut inferred_containers: BTreeSet<Vec<u16>> = BTreeSet::new();
    {
        let mut scan_i = 0;
        while scan_i < records.len() {
            if records[scan_i].kind == Kind::Tag {
                if let Some((name, closing, _)) = tag_name_slice(source, &records[scan_i]) {
                    if closing {
                        inferred_containers.insert(name.to_vec());
                    }
                }
                scan_i = tag_record_span(records, scan_i);
            } else {
                scan_i += 1;
            }
        }
    }

    // If the document has no tags, pre-scan heading slugs so forward `#hash`
    // links (e.g. a Table of Contents at the top) resolve identically in Rust.
    let has_tags = records.iter().any(|r| r.kind == Kind::Tag);
    let pre_slugs: Option<BTreeSet<String>> = if !has_tags {
        let mut pre = SlugTracker::default();
        let mut scratch_html = Vec::new();
        let mut scratch_plain = String::new();
        let mut dummy_ns = false;
        let mut ok = true;
        for rec in records {
            if matches!(rec.kind, Kind::TextBlock | Kind::InlineBlock) && rec.argument > 0 && rec.argument <= 6 {
                let body = &source[rec.body_start as usize..rec.body_end as usize];
                scratch_plain.clear();
                if rec.kind == Kind::TextBlock {
                    push_plain_utf16(&mut scratch_plain, body);
                    pre.claim(&compute_base_slug(&scratch_plain));
                } else {
                    scratch_html.clear();
                    if emit_inline_html(body, &mut scratch_html, Some(&mut scratch_plain), gfm, false, &mut dummy_ns, None, 0).is_ok() {
                        pre.claim(&compute_base_slug(&scratch_plain));
                    } else {
                        ok = false;
                        break;
                    }
                }
            }
        }
        ok.then_some(pre.targets)
    } else {
        None
    };
    let known_slugs = pre_slugs.as_ref();

    // Count top-level non-blank blocks once so long-prose line hints match
    // `intrinsicProseLines` in `render-nodes.tsx` (>= 200 root blocks).
    let mut top_blocks: u32 = 0;
    {
        let mut ci = 0;
        while ci < records.len() {
            if records[ci].kind != Kind::Blank {
                top_blocks += 1;
            }
            ci = advance_record(records, ci);
        }
    }
    let long_prose_hints = !static_mode && top_blocks >= 200;

    let mut slugs = SlugTracker::default();
    let mut builder = ChunkBuilder::new(descs, html_out);
    let mut react = ReactSpan::default();
    let mut tmp = Vec::with_capacity(4096);
    let mut plain = String::with_capacity(256);
    let mut container_stack: Vec<Vec<u16>> = Vec::new();
    let mut cursor = 0;

    while cursor < records.len() {
        let rec_idx = cursor;
        let rec = &records[rec_idx];

        if rec.kind == Kind::Blank {
            if !container_stack.is_empty() || react.active {
                if react.active {
                    react.source_next = rec.next;
                }
            } else if builder.active {
                builder.extend_blank(rec.next);
            } else if let Some(last) = builder.descs.last_mut() {
                last.source_next = rec.next;
            }
            cursor += 1;
            continue;
        }

        // Track container tag nesting so inner blocks always go to ReactRange.
        if rec.kind == Kind::Tag {
            let next_cursor = tag_record_span(records, rec_idx);
            let span_end = records[next_cursor - 1].end;
            let span_next = records[next_cursor - 1].next;
            let is_comment = source[rec.start as usize..rec.end as usize].starts_with(&[60, 33, 45, 45]);
            if !is_comment {
                let Some((name, closing, empty)) = tag_name_slice(source, rec) else {
                    // Unrecognized tag line (e.g., multi-line opening tag or raw HTML) -> abort islands safely.
                    return -1;
                };
                let paired_same_line = (rec.argument & (1 << 31)) != 0;
                let is_container = if use_forms {
                    forms[rec_idx] == 2 || (forms[rec_idx] == 0 && inferred_containers.contains(name))
                } else {
                    inferred_containers.contains(name)
                };
                if closing {
                    if container_stack.last().is_some_and(|top| top.as_slice() == name) {
                        container_stack.pop();
                    } else if is_container {
                        return -1;
                    }
                } else if !empty && !paired_same_line && is_container {
                    container_stack.push(name.to_vec());
                }
            }
            react.push(&mut builder, rec_idx, rec.start, span_end, span_next);
            cursor = next_cursor;
            continue;
        }

        // Anything inside an open container component MUST stay in ReactRange.
        if !container_stack.is_empty() {
            let next_cursor = advance_record(records, rec_idx);
            let last = &records[next_cursor - 1];
            if matches!(rec.kind, Kind::TextBlock | Kind::InlineBlock) && rec.argument > 0 {
                plain.clear();
                push_plain_utf16(&mut plain, &source[rec.body_start as usize..rec.body_end as usize]);
                slugs.claim(&compute_base_slug(&plain));
            }
            react.push(&mut builder, rec_idx, rec.start, last.end.max(rec.end), last.next.max(rec.next));
            cursor = next_cursor;
            continue;
        }

        // Top-level non-Tag record! Try emitting directly as static HTML.
        tmp.clear();
        let mut block_has_ns = false;
        let mut block_has_code = false;
        let emitted: Result<(usize, u32, u32, u32), ()> = match rec.kind {
            Kind::Rule => {
                tmp.extend_from_slice(b"<hr>");
                Ok((rec_idx + 1, rec.end, rec.next, 24))
            }
            Kind::TextBlock => {
                // Reject if followed by Interpolation records.
                let has_interp = records
                    .get(rec_idx + 1)
                    .is_some_and(|r| r.kind == Kind::Interpolation);
                if has_interp {
                    Err(())
                } else {
                    let body = &source[rec.body_start as usize..rec.body_end as usize];
                    let depth = rec.argument;
                    if depth > 0 && depth <= 6 {
                        plain.clear();
                        push_plain_utf16(&mut plain, body);
                        let slug = slugs.claim_heading(&compute_base_slug(&plain), depth as u8, rec.start, rec.end, &plain);
                        let tag = (b'0' + depth as u8) as char;
                        tmp.push(b'<');
                        tmp.push(b'h');
                        tmp.push(tag as u8);
                        tmp.extend_from_slice(b" id=\"");
                        tmp.extend_from_slice(NS_SENTINEL.as_bytes());
                        tmp.extend_from_slice(slug.as_bytes());
                        tmp.extend_from_slice(b"\">");
                        push_escaped_utf16(&mut tmp, body);
                        tmp.extend_from_slice(b"</h");
                        tmp.push(tag as u8);
                        tmp.push(b'>');
                        block_has_ns = true;
                        Ok((rec_idx + 1, rec.end, rec.next, 44))
                    } else if depth == 0 && !body.is_empty() {
                        let units = estimate_text_units(body);
                        if long_prose_hints && (rec.end - rec.start) >= 512 {
                            let has_cjk = body.iter().any(|&u| {
                                (0x3000..=0x9fff).contains(&u) || (0xac00..=0xd7af).contains(&u)
                            });
                            let cols = if has_cjk { 32 } else { 64 };
                            let lines = ((body.len() + cols - 1) / cols).min(8192);
                            if lines > 2 {
                                tmp.extend_from_slice(b"<p data-rhm-prose-lines=\"");
                                push_u32_decimal(&mut tmp, lines as u32);
                                tmp.extend_from_slice(b"\">");
                            } else {
                                tmp.extend_from_slice(b"<p>");
                            }
                        } else {
                            tmp.extend_from_slice(b"<p>");
                        }
                        push_escaped_utf16(&mut tmp, body);
                        tmp.extend_from_slice(b"</p>");
                        let est_h = (units / 64 + 1).saturating_mul(28).saturating_add(16);
                        Ok((rec_idx + 1, rec.end, rec.next, est_h))
                    } else {
                        Err(())
                    }
                }
            }
            Kind::InlineBlock => {
                let body = &source[rec.body_start as usize..rec.body_end as usize];
                let depth = rec.argument;
                if depth > 0 && depth <= 6 {
                    plain.clear();
                    let mut inner_html = Vec::with_capacity(body.len() + 32);
                    if emit_inline_html(body, &mut inner_html, Some(&mut plain), gfm, markdown_breaks, &mut block_has_ns, known_slugs, 0).is_ok() {
                        let slug = slugs.claim_heading(&compute_base_slug(&plain), depth as u8, rec.start, rec.end, &plain);
                        let tag = b'0' + depth as u8;
                        tmp.push(b'<');
                        tmp.push(b'h');
                        tmp.push(tag);
                        tmp.extend_from_slice(b" id=\"");
                        tmp.extend_from_slice(NS_SENTINEL.as_bytes());
                        tmp.extend_from_slice(slug.as_bytes());
                        tmp.extend_from_slice(b"\">");
                        tmp.extend_from_slice(&inner_html);
                        tmp.extend_from_slice(b"</h");
                        tmp.push(tag);
                        tmp.push(b'>');
                        block_has_ns = true;
                        Ok((rec_idx + 1, rec.end, rec.next, 44))
                    } else {
                        Err(())
                    }
                } else if depth == 0 && !body.is_empty() {
                    tmp.extend_from_slice(b"<p>");
                    if emit_inline_html(body, &mut tmp, None, gfm, markdown_breaks, &mut block_has_ns, known_slugs, 0).is_ok() {
                        tmp.extend_from_slice(b"</p>");
                        let est_h = estimate_paragraph_height(body);
                        Ok((rec_idx + 1, rec.end, rec.next, est_h))
                    } else {
                        Err(())
                    }
                } else {
                    Err(())
                }
            }
            Kind::Table => {
                emit_table(source, records, rec_idx, &mut tmp, gfm, &mut block_has_ns, known_slugs)
                    .map(|(next_c, est_h)| (next_c, rec.end, rec.next, est_h))
            }
            Kind::List => {
                emit_list(source, records, rec_idx, &mut tmp, gfm, markdown_breaks, &mut block_has_ns, known_slugs)
                    .map(|(next_c, est_h)| (next_c, rec.end, rec.next, est_h))
            }
            Kind::Quote => {
                emit_quote(source, records, rec_idx, &mut tmp, gfm, markdown_breaks, &mut block_has_ns, known_slugs)
                    .map(|(next_c, est_h)| (next_c, rec.end, rec.next, est_h))
            }
            Kind::Code if include_code => {
                let est_h = emit_code_block(source, rec, &mut tmp, locale_zh, static_mode);
                block_has_code = true;
                Ok((rec_idx + 1, rec.end, rec.next, est_h))
            }
            _ => Err(()),
        };

        match emitted {
            Ok((next_cursor, b_end, b_next, est_h)) => {
                react.flush(&mut builder, rec_idx);
                builder.push_block(
                    rec.start,
                    b_end,
                    b_next,
                    &tmp,
                    est_h,
                    block_has_ns,
                    block_has_code,
                );
                cursor = next_cursor;
            }
            Err(()) => {
                let next_cursor = advance_record(records, rec_idx);
                react.push(&mut builder, rec_idx, rec.start, rec.end, rec.next);
                cursor = next_cursor;
            }
        }
    }

    if !container_stack.is_empty() {
        descs.clear();
        html_out.clear();
        slugs_out.clear();
        return -1;
    }

    react.flush(&mut builder, records.len());
    builder.flush();

    // Serialize ordered heading slugs (and island heading metadata) separated by `\n`.
    // Island headings encode `slug\tdepth\tstart\tend\ttitle`; container-scoped headings
    // encode only `slug` so `createHeadingAnchors` reserves their anchor without duplicating
    // outline entries already represented by React heading nodes.
    for (idx, entry) in slugs.ordered.iter().enumerate() {
        if idx > 0 {
            slugs_out.push(b'\n');
        }
        slugs_out.extend_from_slice(entry.slug.as_bytes());
        if let Some(ref h) = entry.heading {
            slugs_out.push(b'\t');
            push_u32_decimal(slugs_out, h.depth as u32);
            slugs_out.push(b'\t');
            push_u32_decimal(slugs_out, h.start);
            slugs_out.push(b'\t');
            push_u32_decimal(slugs_out, h.end);
            slugs_out.push(b'\t');
            slugs_out.extend_from_slice(h.title.as_bytes());
        }
    }

    descs.len() as i32
}

fn advance_record(records: &[Record], idx: usize) -> usize {
    let rec = &records[idx];
    match rec.kind {
        Kind::TextBlock => {
            let mut next = idx + 1;
            while next < records.len() && records[next].kind == Kind::Interpolation {
                next += 1;
            }
            next
        }
        Kind::List | Kind::Quote => idx + 1 + rec.argument as usize,
        Kind::Table => {
            let mut next = idx + 1;
            while next < records.len()
                && records[next].kind == Kind::Cell
                && records[next].start < rec.end
            {
                next += 1;
            }
            next
        }
        Kind::Tag => tag_record_span(records, idx),
        _ => idx + 1,
    }
}
