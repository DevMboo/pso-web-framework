package com.pso.spring.autoconfigure.dispatch;

import java.util.Arrays;
import java.util.List;
import org.springframework.boot.actuate.endpoint.Access;
import org.springframework.boot.actuate.endpoint.InvalidEndpointRequestException;
import org.springframework.boot.actuate.endpoint.annotation.Endpoint;
import org.springframework.boot.actuate.endpoint.annotation.ReadOperation;
import org.springframework.boot.actuate.endpoint.annotation.WriteOperation;
import org.springframework.lang.Nullable;

/**
 * The operator endpoint of the transactional outbox ({@code psooutbox}): a read operation lists the rows the relay gave up on, a write
 * operation replays them ({@link Outbox#replayFailed}). It is OFF by default ({@code defaultAccess = NONE}): it exists only after
 * {@code management.endpoint.psooutbox.access=unrestricted}, and is reachable over HTTP only if it is also exposed
 * ({@code management.endpoints.web.exposure.include}), which must then sit behind the service's authentication or a management port
 * that is not public. The programmatic API ({@link Outbox#failed}, {@link Outbox#replayFailed}) needs none of this.
 */
@Endpoint(id = "psooutbox", defaultAccess = Access.NONE)
public class PsoOutboxEndpoint {

    private final Outbox outbox;

    public PsoOutboxEndpoint(Outbox outbox) {
        this.outbox = outbox;
    }

    /** The failed rows, oldest first: id, channel, attempts, error class, when. Never the envelope. */
    @ReadOperation
    public List<Outbox.FailedEvent> failed(@Nullable Integer limit) {
        return outbox.failed(limit == null ? 100 : limit);
    }

    /** {@code {"all": true}} replays every failed row; {@code {"ids": "id1,id2"}} only those (other ids are reported, untouched). */
    @WriteOperation
    public Outbox.ReplayResult replay(@Nullable String ids, @Nullable Boolean all) {
        boolean everything = Boolean.TRUE.equals(all);
        List<String> list = ids == null ? List.of() : Arrays.stream(ids.split(",")).map(String::trim).filter(s -> !s.isEmpty()).toList();
        if (everything == !list.isEmpty()) {
            throw new InvalidEndpointRequestException("give either \"ids\" (comma-separated event ids of failed rows) or \"all\": true", "ids or all required");
        }
        return outbox.replayFailed(everything ? null : list);
    }
}
