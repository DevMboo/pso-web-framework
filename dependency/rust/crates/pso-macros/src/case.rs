//! Name styles for JSON members and enum values. A Rust name is split into words (at `_` and at lower-to-upper boundaries) and joined
//! again in the requested style.

#[derive(Clone, Copy)]
pub(crate) enum Style {
    Camel,
    Pascal,
    Snake,
    ScreamingSnake,
}

impl Style {
    pub(crate) fn parse(name: &str) -> Option<Style> {
        match name {
            "camelCase" => Some(Style::Camel),
            "PascalCase" => Some(Style::Pascal),
            "snake_case" => Some(Style::Snake),
            "SCREAMING_SNAKE_CASE" => Some(Style::ScreamingSnake),
            _ => None,
        }
    }

    pub(crate) const NAMES: &'static str = "camelCase, PascalCase, snake_case, SCREAMING_SNAKE_CASE";

    pub(crate) fn apply(self, ident: &str) -> String {
        let words = words(ident.strip_prefix("r#").unwrap_or(ident));
        match self {
            Style::Camel => {
                words.iter().enumerate().map(|(i, w)| if i == 0 { w.to_lowercase() } else { capitalize(w) }).collect::<String>()
            }
            Style::Pascal => words.iter().map(|w| capitalize(w)).collect(),
            Style::Snake => words.iter().map(|w| w.to_lowercase()).collect::<Vec<_>>().join("_"),
            Style::ScreamingSnake => words.iter().map(|w| w.to_uppercase()).collect::<Vec<_>>().join("_"),
        }
    }
}

fn words(ident: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut current = String::new();
    let mut previous_lower = false;
    for c in ident.chars() {
        if c == '_' {
            if !current.is_empty() {
                words.push(std::mem::take(&mut current));
            }
            previous_lower = false;
            continue;
        }
        if c.is_uppercase() && previous_lower && !current.is_empty() {
            words.push(std::mem::take(&mut current));
        }
        previous_lower = c.is_lowercase() || c.is_ascii_digit();
        current.push(c);
    }
    if !current.is_empty() {
        words.push(current);
    }
    words
}

fn capitalize(word: &str) -> String {
    let lower = word.to_lowercase();
    let mut chars = lower.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().chain(chars).collect(),
        None => String::new(),
    }
}
