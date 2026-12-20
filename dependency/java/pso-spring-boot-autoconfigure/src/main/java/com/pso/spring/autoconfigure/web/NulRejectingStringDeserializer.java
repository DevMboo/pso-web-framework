package com.pso.spring.autoconfigure.web;

import com.fasterxml.jackson.core.JsonParser;
import com.fasterxml.jackson.databind.DeserializationContext;
import com.fasterxml.jackson.databind.deser.std.StringDeserializer;
import com.fasterxml.jackson.databind.exc.InvalidFormatException;
import java.io.IOException;

/**
 * Request text with a NUL character (U+0000) is valid JSON, but no database stores it as text: PostgreSQL refuses it with an error the
 * service did not expect, which became a 500. It is refused while the body is read, so the caller gets the 400 of an unreadable body.
 */
public final class NulRejectingStringDeserializer extends StringDeserializer {

    private static final long serialVersionUID = 1L;

    public static final NulRejectingStringDeserializer INSTANCE = new NulRejectingStringDeserializer();

    @Override
    public String deserialize(JsonParser p, DeserializationContext ctxt) throws IOException {
        String s = super.deserialize(p, ctxt);
        if (s != null && s.indexOf(0) >= 0) {
            throw InvalidFormatException.from(p, "text must not contain the NUL character", null, String.class);
        }
        return s;
    }
}
