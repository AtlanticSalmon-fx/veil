package chat.veil.app;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class VeilUpdateTest {
    @Test
    public void comparesVersions() {
        assertTrue(VeilUpdate.newer("0.3.0", "0.2.9"));
        assertTrue(VeilUpdate.newer("0.10.0", "0.9.3"));
        assertTrue(VeilUpdate.newer("1.0.0", "0.99.99"));
        assertFalse(VeilUpdate.newer("0.3.0", "0.3.0"));
        assertFalse(VeilUpdate.newer("0.2.0", "0.3.0"));
        assertFalse(VeilUpdate.newer("nightly", "0.3.0"));
        assertFalse(VeilUpdate.newer("0.3", "0.2.0"));
    }
}
