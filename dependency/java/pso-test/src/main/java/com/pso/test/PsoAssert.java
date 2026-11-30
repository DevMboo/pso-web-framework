package com.pso.test;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.util.ArrayList;
import java.util.List;
import org.opentest4j.AssertionFailedError;
import org.opentest4j.TestAbortedException;

/**
 * PSO assertions for JUnit 5. They complement JUnit and AssertJ (which stay available): values are compared as JSON and a failure lists
 * every differing path with typed expected and actual values. A failure is an opentest4j {@link AssertionFailedError} with expected and
 * actual, so IDEs keep showing their comparison. Argument order follows JUnit: expected first, actual second.
 */
public final class PsoAssert {

    /** A failed PSO assertion; its message carries the PSO structured comparison. */
    public static final class PsoAssertionFailedError extends AssertionFailedError {
        private final transient List<Diff.Difference> differences;

        public PsoAssertionFailedError(String message, Object expected, Object actual, List<Diff.Difference> differences) {
            super(format(message, expected, actual, differences), Diff.show(expected, 2000), Diff.show(actual, 2000));
            this.differences = differences;
        }

        public List<Diff.Difference> differences() {
            return differences;
        }

        private static String format(String message, Object expected, Object actual, List<Diff.Difference> d) {
            List<String> lines = new ArrayList<>(List.of(message));
            if (d.isEmpty()) {
                lines.add("  Expected: " + Diff.show(expected, 300));
                lines.add("  Actual:   " + Diff.show(actual, 300));
            }
            for (Diff.Difference x : d.subList(0, Math.min(8, d.size()))) {
                lines.add("  " + x.path() + ": expected " + (x.expected() == null ? "(absent)" : x.expected()) + ", actual " + (x.actual() == null ? "(absent)" : x.actual()));
            }
            if (d.size() > 8) {
                lines.add("  ... " + (d.size() - 8) + " more");
            }
            lines.add(Diff.encode(message, Diff.show(expected, 2000), Diff.show(actual, 2000), d, null));
            return String.join("\n", lines);
        }
    }

    private PsoAssert() {
    }

    /** Deep structural equality (as JSON); the failure lists every differing path ($.status, $.items[2].price, ...). */
    public static void assertStructure(Object expected, Object actual) {
        assertStructure(expected, actual, "the value is not the expected one");
    }

    public static void assertStructure(Object expected, Object actual, String message) {
        List<Diff.Difference> d = Diff.values(expected, actual);
        if (!d.isEmpty()) {
            throw new PsoAssertionFailedError(message, expected, actual, d);
        }
    }

    /** {@code actual} has at least the properties of {@code expected} with equal values (a Map or any object). */
    public static void assertMatches(Object expected, Object actual) {
        JsonNode e = Diff.toNode(expected), a = Diff.toNode(actual);
        assertStructure(e, subset(e, a), "the value does not match the expected shape");
    }

    private static JsonNode subset(JsonNode e, JsonNode a) {
        if (!(e instanceof ObjectNode eo) || !(a instanceof ObjectNode ao)) {
            return a;
        }
        ObjectNode out = Diff.MAPPER.createObjectNode();
        eo.fieldNames().forEachRemaining(k -> { if (ao.has(k)) { out.set(k, subset(eo.get(k), ao.get(k))); } });
        return out;
    }

    /**
     * An RFC 9457 problem as every PSO runtime writes it: the HTTP status, {@code application/problem+json}, {@code type}, {@code title} and a
     * matching {@code status} member, plus the PSO {@code code} when given. Takes the status, content type and body of the response
     * (MockMvc: {@code r.getResponse().getStatus(), getContentType(), getContentAsString()}). Returns the problem document.
     */
    public static JsonNode assertProblem(int actualStatus, String contentType, String body, int status, String code) {
        JsonNode p;
        try {
            p = body == null || body.isEmpty() ? Diff.MAPPER.nullNode() : Diff.MAPPER.readTree(body);
        } catch (java.io.IOException e) {
            throw new PsoAssertionFailedError("the response body is not JSON", "an RFC 9457 problem", body, List.of());
        }
        if (actualStatus != status) {
            List<Diff.Difference> d = new ArrayList<>(List.of(new Diff.Difference("status", "changed", String.valueOf(status), String.valueOf(actualStatus))));
            if (p.has("code")) {
                d.add(new Diff.Difference("$.code", "changed", null, p.get("code").toString()));
            }
            throw new PsoAssertionFailedError("HTTP status " + actualStatus + ", expected " + status, status, actualStatus, d);
        }
        if (contentType == null || !contentType.toLowerCase().startsWith("application/problem+json")) {
            throw new PsoAssertionFailedError("content type is " + (contentType == null ? "(missing)" : contentType), "application/problem+json", contentType, List.of());
        }
        List<Diff.Difference> d = new ArrayList<>();
        if (!p.path("type").isTextual()) {
            d.add(new Diff.Difference("$.type", "missing", "a type URI", null));
        }
        if (!p.path("title").isTextual()) {
            d.add(new Diff.Difference("$.title", "missing", "a title", null));
        }
        if (!p.path("status").isInt() || p.get("status").intValue() != status) {
            d.add(new Diff.Difference("$.status", "changed", String.valueOf(status), p.path("status").toString()));
        }
        if (code != null && !code.equals(p.path("code").asText(null))) {
            d.add(new Diff.Difference("$.code", "changed", Diff.toNode(code).toString(), p.path("code").toString()));
        }
        if (!d.isEmpty()) {
            throw new PsoAssertionFailedError("the response is not the expected RFC 9457 problem", java.util.Map.of("status", status, "code", String.valueOf(code)), p, d);
        }
        return p;
    }

    /** Marks a generated or unfinished test INCOMPLETE: pso test reports it as incomplete, never as passed. */
    public static void pending(String reason) {
        throw new TestAbortedException("incomplete: " + reason);
    }
}
