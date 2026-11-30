package com.pso.test;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.junit.jupiter.api.Test;
import org.opentest4j.AssertionFailedError;
import org.opentest4j.TestAbortedException;

/** PSO Testing for Java, tested with real failures: what a failing assertion carries. */
class PsoAssertTests {

    static JsonNode payload(Throwable e) throws Exception {
        Matcher m = Pattern.compile("PSO-DIFF:\\s*([A-Za-z0-9_-]+)").matcher(e.getMessage());
        assertThat(m.find()).as(e.getMessage()).isTrue();
        return new ObjectMapper().readTree(new String(Base64.getUrlDecoder().decode(m.group(1)), StandardCharsets.UTF_8));
    }

    @Test
    void structureFailuresListEveryDifferingPathWithTypes() throws Exception {
        Throwable e = org.junit.jupiter.api.Assertions.assertThrows(AssertionFailedError.class, () ->
            PsoAssert.assertStructure(Map.of("status", "ACTIVE", "stock", 100, "tags", List.of("a", "b")), Map.of("status", "INACTIVE", "stock", 80, "tags", List.of("a"))));
        Map<String, List<String>> byPath = new LinkedHashMap<>();
        payload(e).get("differences").forEach(d -> byPath.put(d.get("path").asText(), java.util.Arrays.asList(d.path("expected").asText(null), d.path("actual").asText(null))));
        assertThat(byPath).containsOnly(Map.entry("$.status", java.util.Arrays.asList("\"ACTIVE\"", "\"INACTIVE\"")), Map.entry("$.stock", java.util.Arrays.asList("100", "80")), Map.entry("$.tags[1]", java.util.Arrays.asList("\"b\"", null)));
        assertThat(((AssertionFailedError) e).isExpectedDefined()).as("IDEs keep their own comparison").isTrue();
    }

    @Test
    void secretsAreNeverShownAndTypeChangesAreReported() {
        List<Diff.Difference> d = Diff.values(Map.of("price", "10.00", "password", "s3cret-A"), Map.of("price", 10, "password", "s3cret-B"));
        assertThat(d).extracting(Diff.Difference::kind).containsExactlyInAnyOrder("type", "changed");
        assertThat(d.toString()).doesNotContain("s3cret");
        assertThat(Diff.redact("Authorization: Bearer abcdefghijklmnop")).isEqualTo("Authorization: Bearer [redacted]");
    }

    @Test
    void matchesComparesOnlyTheExpectedProperties() {
        PsoAssert.assertMatches(Map.of("name", "Desk"), Map.of("id", 1, "name", "Desk", "extra", true));
        assertThatThrownBy(() -> PsoAssert.assertMatches(Map.of("name", "Desk"), Map.of("id", 1, "name", "Chair"))).isInstanceOf(AssertionFailedError.class);
    }

    @Test
    void problemAssertionsCheckRfc9457Members() throws Exception {
        String ok = "{\"type\":\"about:blank\",\"title\":\"Not Found\",\"status\":404,\"code\":\"PSO_NOT_FOUND\"}";
        assertThat(PsoAssert.assertProblem(404, "application/problem+json", ok, 404, "PSO_NOT_FOUND").get("title").asText()).isEqualTo("Not Found");
        Throwable e = org.junit.jupiter.api.Assertions.assertThrows(AssertionFailedError.class, () -> PsoAssert.assertProblem(404, "application/problem+json", "{\"title\":\"x\",\"status\":400}", 404, null));
        List<String> paths = new java.util.ArrayList<>();
        payload(e).get("differences").forEach(d -> paths.add(d.get("path").asText()));
        assertThat(paths).containsExactlyInAnyOrder("$.type", "$.status");
    }

    @Test
    void theTestIdentityProviderRefusesAProductionProcess() {
        assertThatThrownBy(() -> PsoTestJwt.refuseProduction("production", null, null)).isInstanceOf(IllegalStateException.class);
        assertThatThrownBy(() -> PsoTestJwt.refuseProduction(null, "cloud,production", null)).isInstanceOf(IllegalStateException.class);
        assertThatThrownBy(() -> PsoTestJwt.refuseProduction(null, null, "1")).isInstanceOf(IllegalStateException.class);
        PsoTestJwt.refuseProduction("development", "test", null);
    }

    @Test
    void pendingIsAnAbortedTestNeverAPass() {
        assertThatThrownBy(() -> PsoAssert.pending("write the stock scenario")).isInstanceOf(TestAbortedException.class).hasMessage("incomplete: write the stock scenario");
    }
}
