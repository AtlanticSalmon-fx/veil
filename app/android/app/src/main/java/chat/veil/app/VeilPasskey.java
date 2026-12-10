package chat.veil.app;

import android.os.CancellationSignal;
import androidx.core.content.ContextCompat;
import androidx.credentials.CreateCredentialResponse;
import androidx.credentials.CreatePublicKeyCredentialRequest;
import androidx.credentials.CreatePublicKeyCredentialResponse;
import androidx.credentials.Credential;
import androidx.credentials.CredentialManager;
import androidx.credentials.CredentialManagerCallback;
import androidx.credentials.GetCredentialRequest;
import androidx.credentials.GetCredentialResponse;
import androidx.credentials.GetPublicKeyCredentialOption;
import androidx.credentials.PublicKeyCredential;
import androidx.credentials.exceptions.CreateCredentialCancellationException;
import androidx.credentials.exceptions.CreateCredentialException;
import androidx.credentials.exceptions.GetCredentialCancellationException;
import androidx.credentials.exceptions.GetCredentialException;
import androidx.credentials.exceptions.NoCredentialException;

/**
 * Passkeys through Android's Credential Manager, for the Veil page (VeilPush op "passkey").
 *
 * The WebView's own WebAuthn (MainActivity, setWebAuthenticationSupport) signs in with a
 * passkey on this phone, but "a passkey on another device" (scan a QR code with the phone
 * that has it) failed inside the app on a real phone while it worked in Chrome. Credential
 * Manager is what Chrome uses, and it offers all of them. The page hands over the same
 * WebAuthn options JSON it would give the browser and gets the browser's response JSON
 * back; the server checks it exactly as before (the origin is the app's
 * android:apk-key-hash, src/server/android.ts).
 */
final class VeilPasskey {

    interface Done {
        void done(String json, String error);
    }

    private VeilPasskey() {}

    /** kind "create" (new passkey) or "get" (sign in); options: WebAuthn options as JSON. UI thread. */
    static void run(MainActivity activity, String kind, String options, Done done) {
        CredentialManager cm = CredentialManager.create(activity);
        CancellationSignal cancel = new CancellationSignal();
        if ("create".equals(kind)) {
            cm.createCredentialAsync(activity, new CreatePublicKeyCredentialRequest(options), cancel, ContextCompat.getMainExecutor(activity),
                new CredentialManagerCallback<CreateCredentialResponse, CreateCredentialException>() {
                    @Override
                    public void onResult(CreateCredentialResponse r) {
                        if (r instanceof CreatePublicKeyCredentialResponse) done.done(((CreatePublicKeyCredentialResponse) r).getRegistrationResponseJson(), null);
                        else done.done(null, "unexpected response");
                    }

                    @Override
                    public void onError(CreateCredentialException e) {
                        done.done(null, e instanceof CreateCredentialCancellationException ? "cancelled" : String.valueOf(e.getMessage()));
                    }
                });
        } else {
            GetCredentialRequest req = new GetCredentialRequest.Builder().addCredentialOption(new GetPublicKeyCredentialOption(options)).build();
            cm.getCredentialAsync(activity, req, cancel, ContextCompat.getMainExecutor(activity),
                new CredentialManagerCallback<GetCredentialResponse, GetCredentialException>() {
                    @Override
                    public void onResult(GetCredentialResponse r) {
                        Credential c = r.getCredential();
                        if (c instanceof PublicKeyCredential) done.done(((PublicKeyCredential) c).getAuthenticationResponseJson(), null);
                        else done.done(null, "unexpected response");
                    }

                    @Override
                    public void onError(GetCredentialException e) {
                        String why = e instanceof GetCredentialCancellationException ? "cancelled"
                            : e instanceof NoCredentialException ? "none" : String.valueOf(e.getMessage());
                        done.done(null, why);
                    }
                });
        }
    }
}
