//! The service end to end through the real pipeline (parser, security, validation, problems) against PostgreSQL: a database created for
//! this run and dropped after it. They need `PSO_DB_HOST` (and the other `PSO_DB_*` settings): without them they fail and say so. `pso test`
//! runs the unit tests; `pso test --type integration` runs these.
#![allow(clippy::unwrap_used, clippy::panic, reason = "a test fails by panicking")]

/// Integration tests (`pso test --type integration` selects this module): they need PostgreSQL.
mod integration {
    use std::sync::Arc;

    use pso_json::{Value, parse};
    use pso_testing::{TestClient, TestDatabase, TestIssuer, settings};

    const ISSUER: &str = "https://idp.test";
    const AUDIENCE: &str = "pso-api";
    const BASE: &str = "{{prefix}}/products";

    struct Harness {
        client: TestClient<app::State>,
        issuer: Arc<TestIssuer>,
        database: TestDatabase,
    }

    impl Harness {
        /// The service with a fresh database and a test identity provider its real verifier trusts.
        async fn start() -> Harness {
            let settings = settings(
                "{{name}}",
                &[
                    ("PSO_SERVICE_PREFIX", "{{prefix}}"),
                    ("PSO_JWT_ISSUER", ISSUER),
                    ("PSO_JWT_AUDIENCE", AUDIENCE),
                    ("PSO_JWT_JWKS_URI", "https://idp.test/jwks"),
                    ("PSO_JWT_ALGORITHMS", "ES256"),
                    ("PSO_LOG_LEVEL", "error"),
                    ("PSO_RATE_LIMIT_BURST", "1000"),
                ],
            )
            .unwrap();
            let database = TestDatabase::create(&settings)
                .await
                .unwrap()
                .unwrap_or_else(|| panic!("PostgreSQL is not configured: set PSO_DB_HOST, PSO_DB_PORT, PSO_DB_USER and PSO_DB_PASSWORD"));
            let issuer = Arc::new(TestIssuer::new(ISSUER, AUDIENCE).unwrap());
            let service = app::service().settings(database.settings(&settings)).authenticator(issuer.authenticator(&settings).unwrap());
            let client = TestClient::new(service.build(app::routes).await.unwrap());
            Harness { client, issuer, database }
        }

        /// The `Authorization` value of a token with `scope`.
        fn auth(&self, scope: &str) -> String {
            format!("Bearer {}", self.issuer.token("tester", &[scope]).unwrap())
        }

        async fn stop(self) {
            drop(self.client);
            self.database.drop_database().await.unwrap();
        }
    }

    fn json(text: &str) -> Value {
        parse(text).unwrap()
    }

    fn text(value: &Value, member: &str) -> String {
        value.get(member).and_then(Value::as_str).unwrap_or_default().to_owned()
    }

    #[tokio::test]
    async fn crud_lifecycle() {
        let h = Harness::start().await;
        let (write, read) = (h.auth("products:write"), h.auth("products:read"));

        let r = h
            .client
            .post(BASE, &[("authorization", write.as_str())], &json(r#"{"sku": "KB-100", "name": " Keyboard ", "price": "49.90"}"#))
            .await
            .unwrap();
        assert_eq!(r.status, 201, "{}", r.text());
        let p = r.json();
        assert_eq!((text(&p, "name"), text(&p, "price")), ("Keyboard".to_owned(), "49.90".to_owned()));
        assert_eq!(p.get("active").and_then(Value::as_bool), Some(true));
        assert!(text(&p, "createdAt").ends_with('Z') && p.get("version").is_none());
        let id = text(&p, "id");
        assert!(r.header("location").unwrap().ends_with(&format!("/products/{id}")));

        let dup = h
            .client
            .post(BASE, &[("authorization", write.as_str())], &json(r#"{"sku": "KB-100", "name": "Other", "price": "1.00"}"#))
            .await
            .unwrap();
        assert_eq!((dup.status, text(&dup.json(), "code")), (409, "PSO_HTTP_CONFLICT".to_owned()));
        assert_eq!(text(&dup.json(), "detail"), "a product with sku KB-100 already exists");

        let page = h.client.get(&format!("{BASE}?name=keyb&size=10"), &[("authorization", read.as_str())]).await.unwrap().json();
        assert_eq!(page.get("totalItems").and_then(Value::as_i64), Some(1));
        assert_eq!(text(&page.get("items").and_then(Value::as_array).unwrap()[0], "sku"), "KB-100");

        let body = json(r#"{"sku": "KB-100", "name": "Keyboard 2", "price": "59.00", "active": false}"#);
        let put = h.client.put(&format!("{BASE}/{id}"), &[("authorization", write.as_str())], &body).await.unwrap().json();
        assert_eq!(text(&put, "price"), "59.00");
        assert_eq!(put.get("active").and_then(Value::as_bool), Some(false));

        assert_eq!(h.client.delete(&format!("{BASE}/{id}"), &[("authorization", write.as_str())]).await.unwrap().status, 204);
        let gone = h.client.get(&format!("{BASE}/{id}"), &[("authorization", read.as_str())]).await.unwrap();
        assert_eq!((gone.status, text(&gone.json(), "detail")), (404, format!("product {id} does not exist")));
        h.stop().await;
    }

    #[tokio::test]
    async fn paging_sorting_and_filters() {
        let h = Harness::start().await;
        let (write, read) = (h.auth("products:write"), h.auth("products:read"));
        for (sku, name, price) in [("AA-1", "50% off mug", "5.00"), ("BB-2", "Mug", "7.50"), ("CC-3", "Plate", "3.25")] {
            let body = json(&format!(r#"{{"sku": "{sku}", "name": "{name}", "price": "{price}"}}"#));
            assert_eq!(h.client.post(BASE, &[("authorization", write.as_str())], &body).await.unwrap().status, 201);
        }
        let page =
            h.client.get(&format!("{BASE}?sort=price,desc&size=2&page=0"), &[("authorization", read.as_str())]).await.unwrap().json();
        let skus: Vec<String> = page.get("items").and_then(Value::as_array).unwrap().iter().map(|p| text(p, "sku")).collect();
        assert_eq!(skus, ["BB-2", "AA-1"]);
        assert_eq!((page.get("totalItems").and_then(Value::as_i64), page.get("totalPages").and_then(Value::as_i64)), (Some(3), Some(2)));
        // % is text in a name filter, not a wildcard
        let page = h.client.get(&format!("{BASE}?name=50%25"), &[("authorization", read.as_str())]).await.unwrap().json();
        assert_eq!(page.get("totalItems").and_then(Value::as_i64), Some(1));
        let page = h.client.get(&format!("{BASE}?name=MUG&sort=sku"), &[("authorization", read.as_str())]).await.unwrap().json();
        assert_eq!(page.get("totalItems").and_then(Value::as_i64), Some(2));
        for (query, detail) in [("page=-1", "page must be 0 or greater"), ("size=101", "size must be between 1 and 100")] {
            let r = h.client.get(&format!("{BASE}?{query}"), &[("authorization", read.as_str())]).await.unwrap();
            assert_eq!((r.status, text(&r.json(), "detail")), (400, detail.to_owned()));
        }
        h.stop().await;
    }

    #[tokio::test]
    async fn security_and_validation_speak_the_problem_standard() {
        let h = Harness::start().await;
        let r = h.client.get(BASE, &[]).await.unwrap();
        assert_eq!((r.status, r.header("content-type")), (401, Some("application/problem+json")));
        assert_eq!(h.client.post(BASE, &[("authorization", h.auth("products:read").as_str())], &json("{}")).await.unwrap().status, 403);

        let r = h
            .client
            .post(BASE, &[("authorization", h.auth("products:write").as_str())], &json(r#"{"sku": "x", "name": "", "price": "-1"}"#))
            .await
            .unwrap();
        let b = r.json();
        assert_eq!((r.status, text(&b, "code")), (400, "PSO_VALIDATION_FAILED".to_owned()));
        let fields: Vec<String> = b.get("errors").and_then(Value::as_array).unwrap().iter().map(|e| text(e, "field")).collect();
        assert_eq!(fields, ["sku", "name", "price"]);

        let r = h.client.get(&format!("{BASE}?sort=version"), &[("authorization", h.auth("products:read").as_str())]).await.unwrap();
        assert!(r.status == 400 && text(&r.json(), "detail").starts_with("sort must be one of"));
        assert_eq!(h.client.get("/health/ready", &[]).await.unwrap().status, 200);
        h.stop().await;
    }
}
