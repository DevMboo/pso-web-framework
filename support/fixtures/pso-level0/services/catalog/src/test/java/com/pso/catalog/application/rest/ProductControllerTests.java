package com.pso.catalog.application.rest;

import static org.assertj.core.api.Assertions.assertThat;
import static org.hamcrest.Matchers.startsWith;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.delete;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.put;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.pso.test.PsoTestJwt;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;

/**
 * The product API end to end inside the service: the real HTTP layer (MockMvc), real JWT validation (a local JWKS), real
 * PostgreSQL (embedded) with the real Flyway migrations. Nothing is mocked.
 */
@SpringBootTest
@AutoConfigureMockMvc
@ActiveProfiles("test")
class ProductControllerTests {

    private static final PsoTestJwt JWT = new PsoTestJwt();
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String BASE = "/catalog/products";

    @Autowired
    MockMvc mvc;

    @Autowired
    JdbcTemplate jdbc;

    @DynamicPropertySource
    static void jwt(DynamicPropertyRegistry registry) {
        registry.add("pso.security.jwt.jwks-uri", JWT::jwksUri);
        registry.add("pso.security.jwt.issuer", () -> PsoTestJwt.ISSUER);
        registry.add("pso.security.jwt.audience", () -> PsoTestJwt.AUDIENCE);
        registry.add("pso.security.jwt.algorithms", () -> "ES256");
    }

    @AfterAll
    static void stop() {
        JWT.close();
    }

    @BeforeEach
    void empty() {
        jdbc.update("DELETE FROM products");
    }

    private static String bearer(String... scopes) {
        return "Bearer " + JWT.token("user-1", List.of(scopes), List.of());
    }

    /** POST of a JSON body with a token holding the given scopes */
    private MvcResult send(String json, String... scopes) throws Exception {
        return mvc.perform(post(BASE).header("Authorization", bearer(scopes)).contentType(MediaType.APPLICATION_JSON).content(json)).andReturn();
    }

    /** valid bodies, each with distinct unique values */
    private static String sample(int i) {
        return switch (i) {
            case 0 -> "{\"sku\":\"KB-100\",\"name\":\"Sample name 0\",\"description\":\"Sample description 0\",\"price\":\"10.00\",\"active\":true}";
            case 1 -> "{\"sku\":\"KB-101\",\"name\":\"Sample name 1\",\"description\":\"Sample description 1\",\"price\":\"11.00\",\"active\":true}";
            case 2 -> "{\"sku\":\"KB-102\",\"name\":\"Sample name 2\",\"description\":\"Sample description 2\",\"price\":\"12.00\",\"active\":true}";
            case 3 -> "{\"sku\":\"KB-103\",\"name\":\"Sample name 3\",\"description\":\"Sample description 3\",\"price\":\"13.00\",\"active\":true}";
            default -> throw new IllegalArgumentException("sample " + i);
        };
    }

    @Test
    void flywayCreatedTheTableWithItsConstraints() {
        assertThat(jdbc.queryForObject("SELECT count(*) FROM flyway_schema_history WHERE version = '1' AND success", Integer.class)).isEqualTo(1);
    }

    @Test
    void createReadUpdateDelete() throws Exception {
        MvcResult created = send(sample(0), "products:write");
        assertThat(created.getResponse().getStatus()).isEqualTo(201);
        JsonNode p = JSON.readTree(created.getResponse().getContentAsString());
        String id = p.get("id").asText();
        assertThat(created.getResponse().getHeader("Location")).endsWith(BASE + "/" + id);
        assertThat(p.has("version")).as("internal columns never leave the service").isFalse();
        assertThat(p.get("createdAt").asText()).endsWith("Z");
        assertThat(p.get("price").isTextual()).as("exact decimal as a string").isTrue();

        mvc.perform(get(BASE + "/" + id).header("Authorization", bearer("products:read"))).andExpect(status().isOk()).andExpect(jsonPath("$.id").value(id));

        mvc.perform(put(BASE + "/" + id).header("Authorization", bearer("products:write")).contentType(MediaType.APPLICATION_JSON).content(sample(1)))
            .andExpect(status().isOk()).andExpect(jsonPath("$.id").value(id));

        mvc.perform(delete(BASE + "/" + id).header("Authorization", bearer("products:write"))).andExpect(status().isNoContent());
        mvc.perform(get(BASE + "/" + id).header("Authorization", bearer("products:read"))).andExpect(status().isNotFound())
            .andExpect(jsonPath("$.code").value("PSO_HTTP_NOT_FOUND"));
        assertThat(jdbc.queryForObject("SELECT count(*) FROM products", Integer.class)).isZero();
    }

    @Test
    void invalidBodiesAreRejectedWithTheFieldsAtFault() throws Exception {
        MvcResult r = send("{}", "products:write");
        assertThat(r.getResponse().getStatus()).isEqualTo(400);
        JsonNode problem = JSON.readTree(r.getResponse().getContentAsString());
        assertThat(problem.get("code").asText()).isEqualTo("PSO_VALIDATION_FAILED");
        assertThat(problem.get("errors").toString()).contains("sku");
        assertThat(send("{not json", "products:write").getResponse().getStatus()).isEqualTo(400);
        assertThat(send(sample(0).replaceFirst("\\{", "{\"unexpected\":1,"), "products:write").getResponse().getStatus()).as("a property outside the contract is refused").isEqualTo(400);
        assertThat(jdbc.queryForObject("SELECT count(*) FROM products", Integer.class)).isZero();
    }

    @Test
    void aDuplicateSkuIsAConflict() throws Exception {
        assertThat(send(sample(0), "products:write").getResponse().getStatus()).isEqualTo(201);
        MvcResult dup = send(sample(0), "products:write");
        assertThat(dup.getResponse().getStatus()).isEqualTo(409);
        JsonNode problem = JSON.readTree(dup.getResponse().getContentAsString());
        assertThat(problem.get("code").asText()).isEqualTo("PSO_HTTP_CONFLICT");
        assertThat(problem.get("detail").asText()).contains("already exists");
    }

    /** concurrent creations of the same sku race past the first check: the database constraint still lets exactly one win */
    @Test
    void concurrentDuplicatesCreateExactlyOneRow() throws Exception {
        ExecutorService pool = Executors.newFixedThreadPool(8);
        try {
            List<Callable<Integer>> calls = new ArrayList<>();
            for (int i = 0; i < 8; i++) {
                calls.add(() -> send(sample(2), "products:write").getResponse().getStatus());
            }
            List<Integer> statuses = new ArrayList<>();
            for (Future<Integer> f : pool.invokeAll(calls)) {
                statuses.add(f.get());
            }
            assertThat(statuses).containsOnly(201, 409);
            assertThat(statuses.stream().filter(s -> s == 201).count()).isEqualTo(1);
            assertThat(jdbc.queryForObject("SELECT count(*) FROM products", Integer.class)).isEqualTo(1);
        } finally {
            pool.shutdownNow();
        }
    }

    @Test
    void missingResourcesAndMalformedIds() throws Exception {
        mvc.perform(get(BASE + "/00000000-0000-0000-0000-000000000000").header("Authorization", bearer("products:read"))).andExpect(status().isNotFound());
        mvc.perform(get(BASE + "/not-a-uuid").header("Authorization", bearer("products:read"))).andExpect(status().isBadRequest());
        mvc.perform(delete(BASE + "/00000000-0000-0000-0000-000000000000").header("Authorization", bearer("products:write"))).andExpect(status().isNotFound());
    }

    @Test
    void authenticationAndAuthorization() throws Exception {
        mvc.perform(get(BASE)).andExpect(status().isUnauthorized());
        mvc.perform(get(BASE).header("Authorization", "Bearer not-a-token")).andExpect(status().isUnauthorized());
        mvc.perform(get(BASE).header("Authorization", bearer("other:scope"))).andExpect(status().isForbidden());
        assertThat(send(sample(0), "products:read").getResponse().getStatus()).as("reading does not allow writing").isEqualTo(403);
    }

    @Test
    void paginationSortingAndFilteringRunInTheDatabase() throws Exception {
        for (int i = 0; i < 3; i++) {
            assertThat(send(sample(i), "products:write").getResponse().getStatus()).isEqualTo(201);
        }
        mvc.perform(get(BASE + "?size=2&page=0&sort=createdAt,asc").header("Authorization", bearer("products:read")))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.items.length()").value(2))
            .andExpect(jsonPath("$.totalItems").value(3))
            .andExpect(jsonPath("$.totalPages").value(2))
            .andExpect(jsonPath("$.page").value(0))
            .andExpect(jsonPath("$.size").value(2));
        mvc.perform(get(BASE + "?size=2&page=1&sort=createdAt,asc").header("Authorization", bearer("products:read"))).andExpect(jsonPath("$.items.length()").value(1));
        mvc.perform(get(BASE + "?sort=version").header("Authorization", bearer("products:read"))).andExpect(status().isBadRequest()).andExpect(jsonPath("$.detail").value(startsWith("sort must be one of")));
        mvc.perform(get(BASE + "?size=101").header("Authorization", bearer("products:read"))).andExpect(status().isBadRequest());
        mvc.perform(get(BASE + "?page=-1").header("Authorization", bearer("products:read"))).andExpect(status().isBadRequest());
        mvc.perform(get(BASE + "?sku=" + JSON.readTree(sample(1)).get("sku").asText()).header("Authorization", bearer("products:read"))).andExpect(jsonPath("$.totalItems").value(1));
        mvc.perform(get(BASE + "?name=%25").header("Authorization", bearer("products:read"))).andExpect(jsonPath("$.totalItems").value(0));
    }
}
