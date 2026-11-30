package com.pso.test;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Base64;
import java.util.IdentityHashMap;
import java.util.Iterator;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * Expected-versus-actual comparison and redaction with the semantics of the other PSO testing libraries. Values are compared as JSON
 * (Jackson), the shape an API returns. The structured result travels in the failure message as one line, {@code PSO-DIFF: <base64url JSON>},
 * which {@code pso test} reads; JUnit and the IDE show the text above it.
 */
public final class Diff {

    /** One difference at a JSON path ({@code $} is the whole value). */
    public record Difference(String path, String kind, String expected, String actual) {
    }

    public static final String MARKER = "PSO-DIFF:";
    static final ObjectMapper MAPPER = new ObjectMapper().findAndRegisterModules();
    private static final Pattern SENSITIVE_KEY = Pattern.compile("pass(word|wd)?|secret|token|api[-_]?key|authori[sz]ation|cookie|private[-_]?key|credential|client[-_]?secret|signing[-_]?key", Pattern.CASE_INSENSITIVE);
    private static final Map<Pattern, String> RULES = new java.util.LinkedHashMap<>();

    static {
        RULES.put(Pattern.compile("-----BEGIN [A-Z ]*PRIVATE KEY-----[\\s\\S]*?-----END [A-Z ]*PRIVATE KEY-----"), "[redacted private key]");
        RULES.put(Pattern.compile("\\b(Bearer|Basic)\\s+[A-Za-z0-9._~+/=-]{8,}"), "$1 [redacted]");
        RULES.put(Pattern.compile("\\beyJ[A-Za-z0-9_-]{5,}\\.[A-Za-z0-9_-]{5,}\\.[A-Za-z0-9_-]{5,}\\b"), "[redacted jwt]");
        RULES.put(Pattern.compile("(\"?(?:password|passwd|secret|token|access_token|refresh_token|id_token|client_secret|api[-_]?key|authorization)\"?\\s*[:=]\\s*\"?)(?!(?:Bearer|Basic) )[^\"&,\\s}]{1,512}", Pattern.CASE_INSENSITIVE), "$1[redacted]");
        RULES.put(Pattern.compile("([a-z][a-z0-9+.-]*://[^:/\\s@]+:)[^@\\s/]+@", Pattern.CASE_INSENSITIVE), "$1[redacted]@");
    }

    private Diff() {
    }

    public static String redact(String text) {
        String t = text;
        for (Map.Entry<Pattern, String> r : RULES.entrySet()) {
            t = r.getKey().matcher(t).replaceAll(r.getValue());
        }
        return t;
    }

    public static JsonNode toNode(Object v) {
        if (v instanceof JsonNode n) {
            return n;
        }
        try {
            return MAPPER.valueToTree(v);
        } catch (IllegalArgumentException e) {
            return MAPPER.getNodeFactory().textNode(String.valueOf(v)); // not serializable (a cycle, a stream): compared by its text
        }
    }

    public static String show(Object v, int limit) {
        String s = redact(toNode(v).toString());
        return s.length() > limit ? s.substring(0, limit) + "... (" + s.length() + " characters)" : s;
    }

    private static String kindOf(JsonNode n) {
        if (n == null || n.isNull() || n.isMissingNode()) {
            return "null";
        }
        return n.isObject() ? "object" : n.isArray() ? "array" : n.isTextual() ? "string" : n.isNumber() ? "number" : n.isBoolean() ? "boolean" : n.getNodeType().name().toLowerCase();
    }

    public static List<Difference> values(Object expected, Object actual) {
        List<Difference> out = new ArrayList<>();
        walk(toNode(expected), toNode(actual), "$", 0, false, out, new IdentityHashMap<>());
        return out;
    }

    private static void walk(JsonNode e, JsonNode a, String path, int depth, boolean sensitive, List<Difference> out, Map<JsonNode, JsonNode> active) {
        if (out.size() >= 50 || (e == null ? a == null : e.equals(a))) {
            return;
        }
        String ke = kindOf(e), ka = kindOf(a);
        java.util.function.Function<JsonNode, String> val = x -> sensitive ? "[redacted]" : show(x, 200);
        if (!ke.equals(ka)) {
            out.add(new Difference(path, "type", val.apply(e) + " (" + ke + ")", val.apply(a) + " (" + ka + ")"));
            return;
        }
        if (depth >= 32) {
            out.add(new Difference(path, "changed", "[nested deeper than the comparison limit]", "[nested deeper than the comparison limit]"));
            return;
        }
        if (e instanceof ArrayNode ea && a instanceof ArrayNode aa) {
            for (int i = 0; i < Math.max(ea.size(), aa.size()) && out.size() < 50; i++) {
                String p = path + "[" + i + "]";
                if (i >= aa.size()) {
                    out.add(new Difference(p, "missing", val.apply(ea.get(i)), null));
                } else if (i >= ea.size()) {
                    out.add(new Difference(p, "unexpected", null, val.apply(aa.get(i))));
                } else {
                    walk(ea.get(i), aa.get(i), p, depth + 1, sensitive, out, active);
                }
            }
            return;
        }
        if (e instanceof ObjectNode eo && a instanceof ObjectNode ao) {
            Set<String> keys = new LinkedHashSet<>();
            eo.fieldNames().forEachRemaining(keys::add);
            ao.fieldNames().forEachRemaining(keys::add);
            for (String k : keys) {
                String p = k.matches("[A-Za-z_$][A-Za-z0-9_$]*") ? path + "." + k : path + "[" + toNode(k) + "]";
                boolean sens = sensitive || SENSITIVE_KEY.matcher(k).find();
                java.util.function.Function<JsonNode, String> v2 = x -> sens ? "[redacted]" : show(x, 200);
                if (!ao.has(k)) {
                    out.add(new Difference(p, "missing", v2.apply(eo.get(k)), null));
                } else if (!eo.has(k)) {
                    out.add(new Difference(p, "unexpected", null, v2.apply(ao.get(k))));
                } else {
                    walk(eo.get(k), ao.get(k), p, depth + 1, sens, out, active);
                }
            }
            return;
        }
        out.add(new Difference(path, "changed", val.apply(e), val.apply(a)));
    }

    public static String encode(String message, String expected, String actual, List<Difference> differences, String code) {
        ObjectNode o = MAPPER.createObjectNode().put("v", 1).put("message", message);
        if (expected != null) {
            o.put("expected", expected);
        }
        if (actual != null) {
            o.put("actual", actual);
        }
        if (differences != null && !differences.isEmpty()) {
            ArrayNode arr = o.putArray("differences");
            for (Difference d : differences) {
                ObjectNode x = arr.addObject().put("path", d.path()).put("kind", d.kind());
                if (d.expected() != null) {
                    x.put("expected", d.expected());
                }
                if (d.actual() != null) {
                    x.put("actual", d.actual());
                }
            }
        }
        if (code != null) {
            o.put("code", code);
        }
        return MARKER + " " + Base64.getUrlEncoder().withoutPadding().encodeToString(o.toString().getBytes(StandardCharsets.UTF_8));
    }

    static Iterator<String> fields(JsonNode n) {
        return n.fieldNames();
    }
}
