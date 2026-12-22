//! The regular expressions of payload contracts (`"pattern"` in a schema), with the meaning ECMAScript gives them.
//!
//! A pattern is compiled once, when the declarations are loaded, and matched with a Pike VM: every position of the input is visited
//! once per instruction, so the time is linear in the length of the input and no pattern can backtrack catastrophically. The input is
//! read as UTF-16 code units, as the TypeScript reference reads it without the `u` flag.
//!
//! Supported: literals and escapes (`\d \D \w \W \s \S \b \B \n \r \t \f \v \0 \cX \xHH \uHHHH` and identity escapes), `.`, classes
//! with ranges and negation, `^` and `$` (start and end of the input), groups `( )`, `(?: )` and `(?<name> )`, alternation, and the
//! quantifiers `* + ? {n} {n,} {n,m}` with their lazy forms. Refused when the pattern is compiled, so that a contract never relies on
//! something one runtime would read differently: backreferences, lookahead and lookbehind, and Unicode property escapes.

use std::fmt;

/// The longest pattern accepted, in UTF-16 code units.
pub const MAX_PATTERN_LENGTH: usize = 1000;
/// The largest compiled program accepted (counted repetitions are expanded).
pub const MAX_PROGRAM: usize = 4096;
/// The deepest nesting of groups accepted.
pub const MAX_NESTING: usize = 64;
/// The largest bound of a counted repetition (`{n,m}`).
pub const MAX_REPEAT: u32 = 1000;

/// A compiled pattern.
#[derive(Clone, Debug)]
pub struct Regex {
    program: Vec<Inst>,
    sets: Vec<Vec<(u16, u16)>>,
}

/// Why a pattern was not accepted.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RegexError(pub String);

impl fmt::Display for RegexError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for RegexError {}

#[derive(Clone, Copy, Debug)]
enum Inst {
    Unit(u16),
    Set(usize),
    Split(usize, usize),
    Jmp(usize),
    Start,
    End,
    Boundary(bool),
    Match,
}

#[derive(Clone, Debug)]
enum Node {
    Empty,
    Unit(u16),
    Set(Vec<(u16, u16)>),
    Start,
    End,
    Boundary(bool),
    Concat(Vec<Node>),
    Alt(Vec<Node>),
    Repeat(Box<Node>, u32, Option<u32>),
}

const DIGIT: &[(u16, u16)] = &[(0x30, 0x39)];
const WORD: &[(u16, u16)] = &[(0x30, 0x39), (0x41, 0x5A), (0x5F, 0x5F), (0x61, 0x7A)];
const SPACE: &[(u16, u16)] = &[
    (0x09, 0x0D),
    (0x20, 0x20),
    (0xA0, 0xA0),
    (0x1680, 0x1680),
    (0x2000, 0x200A),
    (0x2028, 0x2029),
    (0x202F, 0x202F),
    (0x205F, 0x205F),
    (0x3000, 0x3000),
    (0xFEFF, 0xFEFF),
];
const LINE_TERMINATORS: &[(u16, u16)] = &[(0x0A, 0x0A), (0x0D, 0x0D), (0x2028, 0x2029)];

impl Regex {
    /// Compiles `pattern`.
    ///
    /// # Errors
    /// A [`RegexError`] naming what is not valid or not supported.
    pub fn new(pattern: &str) -> Result<Regex, RegexError> {
        let units: Vec<u16> = pattern.encode_utf16().collect();
        if units.len() > MAX_PATTERN_LENGTH {
            return Err(RegexError(format!("the pattern is longer than {MAX_PATTERN_LENGTH} characters")));
        }
        let mut parser = Parser { units: &units, pos: 0, depth: 0 };
        let node = parser.alternation()?;
        if parser.pos < units.len() {
            return Err(RegexError("unmatched )".to_owned()));
        }
        let mut compiler = Compiler { program: Vec::new(), sets: Vec::new() };
        compiler.emit_node(&node)?;
        compiler.push(Inst::Match)?;
        Ok(Regex { program: compiler.program, sets: compiler.sets })
    }

    /// Whether the pattern matches somewhere in `text` (ECMAScript `RegExp.prototype.test`).
    pub fn is_match(&self, text: &str) -> bool {
        let input: Vec<u16> = text.encode_utf16().collect();
        let size = self.program.len();
        let mut current = Threads::new(size);
        let mut next = Threads::new(size);
        let mut stack = Vec::new();
        for pos in 0..=input.len() {
            self.add(&mut current, 0, pos, &input, &mut stack);
            for &pc in &current.list {
                match self.program[pc] {
                    Inst::Match => return true,
                    Inst::Unit(u) if input.get(pos) == Some(&u) => self.add(&mut next, pc + 1, pos + 1, &input, &mut stack),
                    Inst::Set(s) if input.get(pos).is_some_and(|&u| in_set(&self.sets[s], u)) => {
                        self.add(&mut next, pc + 1, pos + 1, &input, &mut stack);
                    }
                    _ => {}
                }
            }
            std::mem::swap(&mut current, &mut next);
            next.clear();
        }
        false
    }

    /// Follows the instructions that consume nothing from `pc` at `pos` and records the ones that do (and `Match`).
    fn add(&self, threads: &mut Threads, pc: usize, pos: usize, input: &[u16], stack: &mut Vec<usize>) {
        stack.push(pc);
        while let Some(pc) = stack.pop() {
            if !threads.visit(pc) {
                continue;
            }
            match self.program[pc] {
                Inst::Jmp(to) => stack.push(to),
                Inst::Split(a, b) => {
                    stack.push(b);
                    stack.push(a);
                }
                Inst::Start => {
                    if pos == 0 {
                        stack.push(pc + 1);
                    }
                }
                Inst::End => {
                    if pos == input.len() {
                        stack.push(pc + 1);
                    }
                }
                Inst::Boundary(want) => {
                    let before = pos > 0 && is_word(input[pos - 1]);
                    let after = input.get(pos).is_some_and(|&u| is_word(u));
                    if (before != after) == want {
                        stack.push(pc + 1);
                    }
                }
                Inst::Unit(_) | Inst::Set(_) | Inst::Match => threads.list.push(pc),
            }
        }
    }
}

struct Threads {
    list: Vec<usize>,
    seen: Vec<bool>,
}

impl Threads {
    fn new(size: usize) -> Threads {
        Threads { list: Vec::with_capacity(size), seen: vec![false; size] }
    }

    fn visit(&mut self, pc: usize) -> bool {
        !std::mem::replace(&mut self.seen[pc], true)
    }

    fn clear(&mut self) {
        self.list.clear();
        self.seen.fill(false);
    }
}

fn is_word(u: u16) -> bool {
    in_set(WORD, u)
}

fn in_set(set: &[(u16, u16)], u: u16) -> bool {
    set.binary_search_by(|&(lo, hi)| {
        if hi < u {
            std::cmp::Ordering::Less
        } else if lo > u {
            std::cmp::Ordering::Greater
        } else {
            std::cmp::Ordering::Equal
        }
    })
    .is_ok()
}

/// Sorted, merged ranges.
fn normalize(mut ranges: Vec<(u16, u16)>) -> Vec<(u16, u16)> {
    ranges.sort_unstable();
    let mut out: Vec<(u16, u16)> = Vec::with_capacity(ranges.len());
    for (lo, hi) in ranges {
        match out.last_mut() {
            Some(last) if u32::from(lo) <= u32::from(last.1) + 1 => last.1 = last.1.max(hi),
            _ => out.push((lo, hi)),
        }
    }
    out
}

/// Every code unit not in `set` (which is normalized).
fn complement(set: &[(u16, u16)]) -> Vec<(u16, u16)> {
    let mut out = Vec::with_capacity(set.len() + 1);
    let mut next: u32 = 0;
    for &(lo, hi) in set {
        if u32::from(lo) > next {
            out.push((unit(next), lo - 1));
        }
        next = u32::from(hi) + 1;
    }
    if next <= 0xFFFF {
        out.push((unit(next), 0xFFFF));
    }
    out
}

/// A code unit known to be at most 0xFFFF.
fn unit(value: u32) -> u16 {
    u16::try_from(value).unwrap_or(u16::MAX)
}

struct Parser<'a> {
    units: &'a [u16],
    pos: usize,
    depth: usize,
}

enum Atom {
    Unit(u16),
    Set(Vec<(u16, u16)>),
}

impl Parser<'_> {
    fn peek(&self) -> Option<u16> {
        self.units.get(self.pos).copied()
    }

    fn peek_at(&self, offset: usize) -> Option<u16> {
        self.units.get(self.pos + offset).copied()
    }

    fn eat(&mut self, u: u8) -> bool {
        if self.peek() == Some(u16::from(u)) {
            self.pos += 1;
            true
        } else {
            false
        }
    }

    fn alternation(&mut self) -> Result<Node, RegexError> {
        let mut branches = vec![self.concat()?];
        while self.eat(b'|') {
            branches.push(self.concat()?);
        }
        Ok(if branches.len() == 1 { branches.pop().unwrap_or(Node::Empty) } else { Node::Alt(branches) })
    }

    fn concat(&mut self) -> Result<Node, RegexError> {
        let mut items = Vec::new();
        while let Some(u) = self.peek() {
            if u == u16::from(b'|') || u == u16::from(b')') {
                break;
            }
            items.push(self.quantified()?);
        }
        Ok(match items.len() {
            0 => Node::Empty,
            1 => items.pop().unwrap_or(Node::Empty),
            _ => Node::Concat(items),
        })
    }

    fn quantified(&mut self) -> Result<Node, RegexError> {
        let atom = self.atom()?;
        let Some((min, max)) = self.quantifier()? else {
            return Ok(atom);
        };
        if matches!(atom, Node::Start | Node::End | Node::Boundary(_)) {
            return Err(RegexError("an assertion cannot be repeated".to_owned()));
        }
        self.eat(b'?'); // lazy: the same verdict for a test
        Ok(Node::Repeat(Box::new(atom), min, max))
    }

    fn quantifier(&mut self) -> Result<Option<(u32, Option<u32>)>, RegexError> {
        let q = match self.peek() {
            Some(0x2A) => Some((0, None)),
            Some(0x2B) => Some((1, None)),
            Some(0x3F) => Some((0, Some(1))),
            Some(0x7B) => return self.braces(),
            _ => None,
        };
        if q.is_some() {
            self.pos += 1;
        }
        Ok(q)
    }

    /// `{n}`, `{n,}` or `{n,m}`; anything else leaves the `{` to be read as a literal, as ECMAScript does without the `u` flag.
    fn braces(&mut self) -> Result<Option<(u32, Option<u32>)>, RegexError> {
        let start = self.pos;
        self.pos += 1;
        let Some(min) = self.number() else {
            self.pos = start;
            return Ok(None);
        };
        let max = if self.eat(b',') {
            if self.peek() == Some(u16::from(b'}')) { None } else { self.number().map_or(Some(u32::MAX), Some) }
        } else {
            Some(min)
        };
        if max == Some(u32::MAX) || !self.eat(b'}') {
            self.pos = start;
            return Ok(None);
        }
        if min > MAX_REPEAT || max.is_some_and(|m| m > MAX_REPEAT) {
            return Err(RegexError(format!("a repetition bound is above {MAX_REPEAT}")));
        }
        if max.is_some_and(|m| m < min) {
            return Err(RegexError("numbers out of order in a {} quantifier".to_owned()));
        }
        Ok(Some((min, max)))
    }

    fn number(&mut self) -> Option<u32> {
        let start = self.pos;
        let mut value: u32 = 0;
        while let Some(d) = self.peek().filter(|u| (0x30..=0x39).contains(u)) {
            value = value.saturating_mul(10).saturating_add(u32::from(d - 0x30));
            self.pos += 1;
        }
        (self.pos > start).then_some(value.min(MAX_REPEAT + 1))
    }

    fn atom(&mut self) -> Result<Node, RegexError> {
        let Some(u) = self.peek() else {
            return Ok(Node::Empty);
        };
        self.pos += 1;
        match u {
            0x5E => Ok(Node::Start),
            0x24 => Ok(Node::End),
            0x2E => Ok(Node::Set(complement(LINE_TERMINATORS))),
            0x28 => self.group(),
            0x5B => self.class(),
            0x5C => self.escape(),
            0x2A | 0x2B | 0x3F => Err(RegexError("nothing to repeat".to_owned())),
            0x7B => {
                self.pos -= 1;
                if self.braces()?.is_some() {
                    return Err(RegexError("nothing to repeat".to_owned()));
                }
                self.pos += 1;
                Ok(Node::Unit(u))
            }
            _ => Ok(Node::Unit(u)),
        }
    }

    fn group(&mut self) -> Result<Node, RegexError> {
        if self.eat(b'?') {
            if self.eat(b':') {
                // a group that captures nothing
            } else if self.eat(b'<') {
                if matches!(self.peek(), Some(0x3D | 0x21)) {
                    return Err(RegexError("lookbehind is not supported".to_owned()));
                }
                let start = self.pos;
                while self
                    .peek()
                    .is_some_and(|u| u == 0x24 || u == 0x5F || char::from_u32(u32::from(u)).is_some_and(|c| c.is_ascii_alphanumeric()))
                {
                    self.pos += 1;
                }
                if self.pos == start || !self.eat(b'>') {
                    return Err(RegexError("invalid group name".to_owned()));
                }
            } else if matches!(self.peek(), Some(0x3D | 0x21)) {
                return Err(RegexError("lookahead is not supported".to_owned()));
            } else {
                return Err(RegexError("invalid group".to_owned()));
            }
        }
        self.depth += 1;
        if self.depth > MAX_NESTING {
            return Err(RegexError(format!("groups are nested more than {MAX_NESTING} deep")));
        }
        let node = self.alternation()?;
        self.depth -= 1;
        if !self.eat(b')') {
            return Err(RegexError("unterminated group".to_owned()));
        }
        Ok(node)
    }

    fn escape(&mut self) -> Result<Node, RegexError> {
        match self.peek() {
            Some(0x62) => {
                self.pos += 1;
                Ok(Node::Boundary(true))
            }
            Some(0x42) => {
                self.pos += 1;
                Ok(Node::Boundary(false))
            }
            _ => Ok(match self.escape_atom(false)? {
                Atom::Unit(u) => Node::Unit(u),
                Atom::Set(s) => Node::Set(s),
            }),
        }
    }

    /// The escape after a backslash, outside a class or inside one (where `\b` is a backspace).
    fn escape_atom(&mut self, in_class: bool) -> Result<Atom, RegexError> {
        let Some(u) = self.peek() else {
            return Err(RegexError("\\ at end of pattern".to_owned()));
        };
        self.pos += 1;
        let c = char::from_u32(u32::from(u)).unwrap_or('\u{FFFD}');
        Ok(match c {
            'd' => Atom::Set(DIGIT.to_vec()),
            'D' => Atom::Set(complement(DIGIT)),
            'w' => Atom::Set(WORD.to_vec()),
            'W' => Atom::Set(complement(WORD)),
            's' => Atom::Set(SPACE.to_vec()),
            'S' => Atom::Set(complement(SPACE)),
            'n' => Atom::Unit(0x0A),
            'r' => Atom::Unit(0x0D),
            't' => Atom::Unit(0x09),
            'f' => Atom::Unit(0x0C),
            'v' => Atom::Unit(0x0B),
            'b' if in_class => Atom::Unit(0x08),
            '0' if !self.peek().is_some_and(|d| (0x30..=0x39).contains(&d)) => Atom::Unit(0),
            '0'..='9' => return Err(RegexError("backreferences and octal escapes are not supported".to_owned())),
            'k' => return Err(RegexError("named backreferences are not supported".to_owned())),
            'p' | 'P' => return Err(RegexError("Unicode property escapes are not supported".to_owned())),
            'c' => match self.peek().and_then(|x| char::from_u32(u32::from(x))).filter(char::is_ascii_alphabetic) {
                Some(letter) => {
                    self.pos += 1;
                    Atom::Unit(unit(u32::from(letter) % 32))
                }
                None => return Err(RegexError("invalid \\c escape".to_owned())),
            },
            'x' => self.hex(2).map_or(Atom::Unit(u), Atom::Unit),
            'u' => self.hex(4).map_or(Atom::Unit(u), Atom::Unit),
            _ => Atom::Unit(u),
        })
    }

    fn hex(&mut self, count: usize) -> Option<u16> {
        let mut value: u32 = 0;
        for i in 0..count {
            let d = char::from_u32(u32::from(self.peek_at(i)?))?.to_digit(16)?;
            value = value * 16 + d;
        }
        self.pos += count;
        Some(unit(value))
    }

    fn class(&mut self) -> Result<Node, RegexError> {
        let negated = self.eat(b'^');
        let mut ranges = Vec::new();
        loop {
            let Some(u) = self.peek() else {
                return Err(RegexError("unterminated character class".to_owned()));
            };
            if u == 0x5D {
                self.pos += 1;
                break;
            }
            let first = self.class_atom()?;
            let is_range = self.peek() == Some(0x2D) && self.peek_at(1).is_some_and(|x| x != 0x5D);
            if !is_range {
                match first {
                    Atom::Unit(u) => ranges.push((u, u)),
                    Atom::Set(s) => ranges.extend(s),
                }
                continue;
            }
            self.pos += 1;
            let last = self.class_atom()?;
            match (first, last) {
                (Atom::Unit(lo), Atom::Unit(hi)) if lo <= hi => ranges.push((lo, hi)),
                (Atom::Unit(_), Atom::Unit(_)) => return Err(RegexError("range out of order in character class".to_owned())),
                _ => return Err(RegexError("a class escape cannot bound a range".to_owned())),
            }
        }
        let set = normalize(ranges);
        Ok(Node::Set(if negated { complement(&set) } else { set }))
    }

    fn class_atom(&mut self) -> Result<Atom, RegexError> {
        let Some(u) = self.peek() else {
            return Err(RegexError("unterminated character class".to_owned()));
        };
        self.pos += 1;
        if u == 0x5C { self.escape_atom(true) } else { Ok(Atom::Unit(u)) }
    }
}

struct Compiler {
    program: Vec<Inst>,
    sets: Vec<Vec<(u16, u16)>>,
}

impl Compiler {
    fn push(&mut self, inst: Inst) -> Result<usize, RegexError> {
        if self.program.len() >= MAX_PROGRAM {
            return Err(RegexError("the pattern is too large once its repetitions are expanded".to_owned()));
        }
        self.program.push(inst);
        Ok(self.program.len() - 1)
    }

    fn patch(&mut self, at: usize, inst: Inst) {
        self.program[at] = inst;
    }

    fn emit_node(&mut self, node: &Node) -> Result<(), RegexError> {
        match node {
            Node::Empty => {}
            Node::Unit(u) => {
                self.push(Inst::Unit(*u))?;
            }
            Node::Set(set) => {
                let index = if let Some(i) = self.sets.iter().position(|s| s == set) {
                    i
                } else {
                    self.sets.push(normalize(set.clone()));
                    self.sets.len() - 1
                };
                self.push(Inst::Set(index))?;
            }
            Node::Start => {
                self.push(Inst::Start)?;
            }
            Node::End => {
                self.push(Inst::End)?;
            }
            Node::Boundary(want) => {
                self.push(Inst::Boundary(*want))?;
            }
            Node::Concat(items) => {
                for item in items {
                    self.emit_node(item)?;
                }
            }
            Node::Alt(branches) => {
                let mut exits = Vec::new();
                for (i, branch) in branches.iter().enumerate() {
                    if i + 1 < branches.len() {
                        let split = self.push(Inst::Split(0, 0))?;
                        self.emit_node(branch)?;
                        exits.push(self.push(Inst::Jmp(0))?);
                        let next = self.program.len();
                        self.patch(split, Inst::Split(split + 1, next));
                    } else {
                        self.emit_node(branch)?;
                    }
                }
                let end = self.program.len();
                for exit in exits {
                    self.patch(exit, Inst::Jmp(end));
                }
            }
            Node::Repeat(item, min, max) => {
                for _ in 0..*min {
                    self.emit_node(item)?;
                }
                match max {
                    None => {
                        let split = self.push(Inst::Split(0, 0))?;
                        self.emit_node(item)?;
                        self.push(Inst::Jmp(split))?;
                        let end = self.program.len();
                        self.patch(split, Inst::Split(split + 1, end));
                    }
                    Some(max) => {
                        let mut splits = Vec::new();
                        for _ in *min..*max {
                            splits.push(self.push(Inst::Split(0, 0))?);
                            self.emit_node(item)?;
                        }
                        let end = self.program.len();
                        for split in splits {
                            self.patch(split, Inst::Split(split + 1, end));
                        }
                    }
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::Regex;

    fn m(pattern: &str, text: &str) -> bool {
        Regex::new(pattern).unwrap().is_match(text)
    }

    #[test]
    fn literals_classes_and_anchors() {
        assert!(m("^[0-9]+$", "123"));
        assert!(!m("^[0-9]+$", "12a"));
        assert!(!m("^[0-9]+$", ""));
        assert!(m("b", "abc"));
        assert!(!m("^b", "abc"));
        assert!(m("^[A-Z][A-Z0-9]*(-[A-Z0-9]+)*$", "KB-100"));
        assert!(!m("^[A-Z][A-Z0-9]*(-[A-Z0-9]+)*$", "KB--100"));
        assert!(m("^[^a-c]$", "d"));
        assert!(!m("^[^a-c]$", "b"));
        assert!(m(r"^\d{3}-\d{4}$", "555-1234"));
        assert!(!m(r"^\d{3}-\d{4}$", "55-1234"));
        assert!(m(r"^a{2,}$", "aaaa"));
        assert!(!m(r"^a{2,3}$", "aaaa"));
        assert!(m(r"^(cat|dog)s?$", "dogs"));
        assert!(!m(r"^(cat|dog)s?$", "cow"));
        assert!(m(r"\bword\b", "a word here"));
        assert!(!m(r"\bword\b", "swordfish"));
        assert!(m(r"^.$", "\u{e9}"));
        assert!(!m(r"^.$", "\n"));
        assert!(m(r"^..$", "\u{1F600}"), "an astral character is two code units, as in ECMAScript without the u flag");
        assert!(m(r"^[\s\S]*$", "any\nthing"));
        assert!(m("a{b", "a{b"), "a {{ that is not a quantifier is a literal");
        assert!(m(r"^\u00e9\x41$", "\u{e9}A"));
        assert!(m("^(?:ab)+$", "abab"));
        assert!(m("^(?<year>[0-9]{4})$", "2026"));
        assert!(m("", "anything"));
        assert!(m("^$", ""));
        assert!(!m("[]", "a"), "an empty class matches nothing");
    }

    #[test]
    fn nested_quantifiers_stay_linear() {
        let text = format!("{}!", "a".repeat(5000));
        assert!(!m("^(a+)+$", &text));
        assert!(!m("^(a|aa)*$", &text));
        assert!(m("(a*)*", &text));
    }

    #[test]
    fn refused_constructs() {
        for bad in [
            r"(a)\1", "(?=a)", "(?!a)", "(?<=a)b", "(?<!a)b", r"\p{L}", "a**", "*a", "(a", "a)", "[a", "[z-a]", "a{3,1}", "a{1001}",
            r"\k<x>", "^*",
        ] {
            assert!(Regex::new(bad).is_err(), "{bad} must be refused");
        }
        assert!(Regex::new("(a{1000}){1000}").is_err(), "the expanded program is bounded");
    }
}
