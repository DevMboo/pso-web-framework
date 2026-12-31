package com.pso.dispatch;

/**
 * The broker did not answer in time. {@code PSO_DISPATCH_UNAVAILABLE}: the event was not sent and never will be, so publishing it again
 * is safe. {@code PSO_DISPATCH_TIMEOUT}: it was sent and not confirmed, so it may still be delivered; publish it again with the same id.
 */
public class BrokerUnavailableException extends DispatchException {

    private final boolean mayBeDelivered;

    private BrokerUnavailableException(String code, String message, boolean mayBeDelivered) {
        super(code, message);
        this.mayBeDelivered = mayBeDelivered;
    }

    public static BrokerUnavailableException notSent(String channel, String reason) {
        return new BrokerUnavailableException("PSO_DISPATCH_UNAVAILABLE", "the event for " + channel + " was not sent: " + reason, false);
    }

    public static BrokerUnavailableException notConfirmed(String channel, String reason) {
        return new BrokerUnavailableException("PSO_DISPATCH_TIMEOUT", "the event for " + channel + " was not confirmed: " + reason + "; it may still be delivered", true);
    }

    /** Whether the event may still reach its consumers. */
    public boolean mayBeDelivered() {
        return mayBeDelivered;
    }
}
