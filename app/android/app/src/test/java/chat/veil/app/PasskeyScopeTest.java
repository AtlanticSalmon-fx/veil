package chat.veil.app;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class PasskeyScopeTest {
    @Test
    public void ownSiteOnly() {
        // The page's own site, as the server names it (its host, or RP_ID set to a parent domain).
        assertTrue(PasskeyScope.allowed("https://chat.example.com", "chat.example.com"));
        assertTrue(PasskeyScope.allowed("https://chat.example.com:8443", "chat.example.com"));
        assertTrue(PasskeyScope.allowed("https://chat.example.com", "example.com"));
        assertTrue(PasskeyScope.allowed("https://chat.example.com", "Chat.Example.COM"));
        // Another Veil server: the request the app must not pass on.
        assertFalse(PasskeyScope.allowed("https://evil.example.net", "chat.example.com"));
        assertFalse(PasskeyScope.allowed("https://evil.workers.dev", "team.workers.dev"));
        assertFalse(PasskeyScope.allowed("https://example.com", "chat.example.com"));
        // Look-alikes.
        assertFalse(PasskeyScope.allowed("https://notchat.example.com", "chat.example.com"));
        assertFalse(PasskeyScope.allowed("https://chat.example.com.evil.net", "chat.example.com"));
        assertFalse(PasskeyScope.allowed("https://chat.example.com", "com"));
        assertFalse(PasskeyScope.allowed("https://chat.example.com", ".example.com"));
        assertFalse(PasskeyScope.allowed("https://chat.example.com", "example.com."));
        assertFalse(PasskeyScope.allowed("https://chat.example.com", ""));
        // Nothing to compare with.
        assertFalse(PasskeyScope.allowed("https://chat.example.com", null));
        assertFalse(PasskeyScope.allowed(null, "chat.example.com"));
        assertFalse(PasskeyScope.allowed("http://chat.example.com", "chat.example.com"));
        assertFalse(PasskeyScope.allowed("not a url", "chat.example.com"));
    }
}
