package com.pso.spring.http;

import com.pso.spring.autoconfigure.PsoAutoConfiguration;
import com.pso.spring.autoconfigure.PsoProperties;
import org.springframework.boot.autoconfigure.AutoConfiguration;
import org.springframework.boot.autoconfigure.condition.ConditionalOnClass;
import org.springframework.boot.autoconfigure.condition.ConditionalOnMissingBean;
import org.springframework.context.annotation.Bean;
import org.springframework.web.client.RestClient;

/** Registers the PSO HTTP client. Configuration errors fail start-up; an application-defined {@link PsoHttpClient} replaces it. */
@AutoConfiguration(after = PsoAutoConfiguration.class)
@ConditionalOnClass(RestClient.class)
public class PsoHttpClientAutoConfiguration {

    /** Client failures become PSO problems (RFC 9457) in servlet applications. */
    @Bean
    @org.springframework.boot.autoconfigure.condition.ConditionalOnWebApplication(type = org.springframework.boot.autoconfigure.condition.ConditionalOnWebApplication.Type.SERVLET)
    @ConditionalOnMissingBean(PsoHttpProblemAdvice.class)
    PsoHttpProblemAdvice psoHttpProblemAdvice() {
        return new PsoHttpProblemAdvice();
    }

    @Bean
    @ConditionalOnMissingBean(PsoHttpClient.class)
    DefaultPsoHttpClient psoHttpClient(PsoProperties props, org.springframework.beans.factory.ObjectProvider<io.micrometer.observation.ObservationRegistry> observations, org.springframework.core.env.Environment env) {
        boolean production = java.util.Arrays.asList(env.getActiveProfiles()).contains("prod");
        return new DefaultPsoHttpClient(props, observations.getIfAvailable(), production, literalInConfigFile(env, "pso.http.client.oauth.client-secret"));
    }

    /**
     * True when the property is written as a literal (not a ${...} placeholder) in a configuration file (application.yml / .properties):
     * a secret belongs in the environment or a secret file, never in a committed file.
     */
    static boolean literalInConfigFile(org.springframework.core.env.Environment env, String property) {
        if (!(env instanceof org.springframework.core.env.ConfigurableEnvironment c)) {
            return false;
        }
        String camel = property.replace("client-secret", "clientSecret");
        for (org.springframework.core.env.PropertySource<?> ps : c.getPropertySources()) {
            if (!(ps instanceof org.springframework.boot.env.OriginTrackedMapPropertySource)) {
                continue; // environment variables, system properties, command line: not a committed file
            }
            for (String name : new String[] { property, camel }) {
                Object raw = ps.getProperty(name);
                if (raw != null && !String.valueOf(raw).isBlank() && !String.valueOf(raw).contains("${")) {
                    return true;
                }
            }
        }
        return false;
    }
}
