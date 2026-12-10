package chat.veil.app;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.fail;

import java.math.BigInteger;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.KeyFactory;
import java.security.KeyPair;
import java.security.interfaces.ECPrivateKey;
import java.security.interfaces.ECPublicKey;
import java.security.spec.ECPrivateKeySpec;
import java.util.Base64;
import org.junit.Test;

/** WebPushCrypto against RFC 8291's own example and against what the Veil server sends. */
public class WebPushCryptoTest {

    private static byte[] b64(String s) {
        return Base64.getUrlDecoder().decode(s);
    }

    private static ECPrivateKey priv(String d, ECPublicKey pub) throws GeneralSecurityException {
        return (ECPrivateKey) KeyFactory.getInstance("EC").generatePrivate(new ECPrivateKeySpec(new BigInteger(1, b64(d)), pub.getParams()));
    }

    private static ECPublicKey pub(String raw) throws GeneralSecurityException {
        // Borrow the curve parameters from a fresh P-256 key.
        ECPublicKey any = (ECPublicKey) WebPushCrypto.generate().getPublic();
        return WebPushCrypto.publicFromRaw(b64(raw), any.getParams());
    }

    @Test
    public void rfc8291Example() throws Exception {
        ECPublicKey ua = pub("BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4");
        byte[] plain = WebPushCrypto.decrypt(
            b64("DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN"),
            priv("q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94", ua),
            ua,
            b64("BTBZMqHH6r4Tts7J_aSIgg"));
        assertEquals("When I grow up, I want to be a watermelon", new String(plain, StandardCharsets.UTF_8));
    }

    /** Made with encryptPayload() in src/server/push.ts (fixed size, padded). */
    @Test
    public void fromVeilServer() throws Exception {
        ECPublicKey ua = pub("BIbX9toFU11_xeWMCp8_JTsYHomp_iBp38ujl6wpsAonbNzSxt8VaCzJwPL_22-JBVOOSBrW0v-qmJpSJsh9Q_k");
        byte[] plain = WebPushCrypto.decrypt(
            b64("UEjwvdwl-yj9GcWop_yxMgAAEABBBIIOnyYsGugXZlgyla5qlJ3M-TI97aVmhm4PfG3LGbiANuI1vLSnb-2smxCpOlkROUtOgTkzuiYV4LmnfR3No3FNdD3oUtjmi_oPG7mbr2aUIXb1ZxeADSlzKQVPTx0i_vm-LlY7Cw49VJ9VjhZKjA9CiyvJIEpZJ8zyzWabCHx9y7Nx_jEGuZDDIrQgfJxk1cGhhWSQGnbMrmkKPWJw2inK2_xiIpKK8usTlLy_3Rze"),
            priv("pjFA8uF3EGb1UZwwn06fwttLWBFbDhMDuhr5usnhfqo", ua),
            ua,
            b64("bnS7sAS21fFM6rSmSuS-mQ"));
        assertEquals("{\"r\":\"FbiHTgDKdQvSQdEWlSbZIg\"}", new String(plain, StandardCharsets.UTF_8));
    }

    @Test
    public void otherKeysCannotRead() throws Exception {
        KeyPair mine = WebPushCrypto.generate();
        try {
            WebPushCrypto.decrypt(
                b64("UEjwvdwl-yj9GcWop_yxMgAAEABBBIIOnyYsGugXZlgyla5qlJ3M-TI97aVmhm4PfG3LGbiANuI1vLSnb-2smxCpOlkROUtOgTkzuiYV4LmnfR3No3FNdD3oUtjmi_oPG7mbr2aUIXb1ZxeADSlzKQVPTx0i_vm-LlY7Cw49VJ9VjhZKjA9CiyvJIEpZJ8zyzWabCHx9y7Nx_jEGuZDDIrQgfJxk1cGhhWSQGnbMrmkKPWJw2inK2_xiIpKK8usTlLy_3Rze"),
                (ECPrivateKey) mine.getPrivate(),
                (ECPublicKey) mine.getPublic(),
                b64("bnS7sAS21fFM6rSmSuS-mQ"));
            fail("decrypted with the wrong key");
        } catch (GeneralSecurityException expected) {
            // ok
        }
    }

    @Test
    public void rawPublicRoundTrip() throws Exception {
        ECPublicKey k = (ECPublicKey) WebPushCrypto.generate().getPublic();
        byte[] raw = WebPushCrypto.rawPublic(k);
        assertEquals(65, raw.length);
        assertArrayEquals(raw, WebPushCrypto.rawPublic(WebPushCrypto.publicFromRaw(raw, k.getParams())));
    }
}
