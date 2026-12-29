//! Trust in one certificate, byte for byte, and in nothing else. Names and dates do
//! not matter: the server's address changes, and a show machine's clock may be years
//! off. It is what keeps the desktop service from taking orders from anybody but the
//! server it was installed for.

use std::sync::Arc;

use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::{CryptoProvider, ring, verify_tls13_signature};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{
    CertificateError, ClientConfig, DigitallySignedStruct, Error, PeerIncompatible, SignatureScheme,
};

#[derive(Debug)]
struct Pinned {
    certificate: CertificateDer<'static>,
    provider: Arc<CryptoProvider>,
}

impl ServerCertVerifier for Pinned {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, Error> {
        if end_entity.as_ref() == self.certificate.as_ref() {
            Ok(ServerCertVerified::assertion())
        } else {
            Err(CertificateError::UnknownIssuer.into())
        }
    }

    fn verify_tls12_signature(
        &self,
        _message: &[u8],
        _certificate: &CertificateDer<'_>,
        _signature: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        Err(PeerIncompatible::Tls12NotOffered.into())
    }

    /// The certificate is public. That the other end holds its key is proven here.
    fn verify_tls13_signature(
        &self,
        message: &[u8],
        certificate: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        verify_tls13_signature(
            message,
            certificate,
            signature,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
    }
}

// Marked deprecated for having no post-quantum key exchange. The other providers need
// a C toolchain per target, and what crosses a show network is of no use in ten years.
#[allow(deprecated)]
fn provider() -> Arc<CryptoProvider> {
    Arc::new(ring::default_provider())
}

/// TLS 1.3 to whoever holds the key of this certificate (DER).
pub fn config(certificate: Vec<u8>) -> Result<Arc<ClientConfig>, Error> {
    let provider = provider();
    let verifier = Arc::new(Pinned {
        certificate: certificate.into(),
        provider: provider.clone(),
    });
    let config = ClientConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS13])?
        .dangerous()
        .with_custom_certificate_verifier(verifier)
        .with_no_client_auth();
    Ok(Arc::new(config))
}

#[cfg(test)]
mod tests {
    use super::*;
    use rcgen::{CertifiedKey, generate_simple_self_signed};
    use rustls::pki_types::PrivatePkcs8KeyDer;
    use rustls::server::{ClientHello, ResolvesServerCert};
    use rustls::{ClientConnection, ServerConfig, ServerConnection, sign};

    type Made = (Vec<u8>, Vec<u8>);

    fn certificate() -> Made {
        let CertifiedKey { cert, signing_key } =
            generate_simple_self_signed(["ShowTrak Server".to_owned()]).unwrap();
        (cert.der().to_vec(), signing_key.serialize_der())
    }

    /// Shows a certificate without a look at whether the key belongs to it.
    #[derive(Debug)]
    struct Shows(Arc<sign::CertifiedKey>);

    impl ResolvesServerCert for Shows {
        fn resolve(&self, _: ClientHello<'_>) -> Option<Arc<sign::CertifiedKey>> {
            Some(self.0.clone())
        }
    }

    fn connect(pinned: &[u8], shown: &[u8], key: &[u8]) -> Result<(), Error> {
        let key = PrivatePkcs8KeyDer::from(key.to_vec()).into();
        let key = ring::sign::any_supported_type(&key).unwrap();
        let shown = sign::CertifiedKey::new(vec![shown.to_vec().into()], key);
        let server = ServerConfig::builder_with_provider(provider())
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_cert_resolver(Arc::new(Shows(Arc::new(shown))));
        let mut server = ServerConnection::new(Arc::new(server)).unwrap();
        let name = ServerName::try_from("10.0.0.5").unwrap();
        let mut client = ClientConnection::new(config(pinned.to_vec())?, name)?;
        while client.is_handshaking() {
            let mut wire = Vec::new();
            while client.wants_write() {
                client.write_tls(&mut wire).unwrap();
            }
            server.read_tls(&mut &wire[..]).unwrap();
            server.process_new_packets()?;
            wire.clear();
            while server.wants_write() {
                server.write_tls(&mut wire).unwrap();
            }
            let mut wire = &wire[..];
            while !wire.is_empty() {
                client.read_tls(&mut wire).unwrap();
                client.process_new_packets()?;
            }
        }
        Ok(())
    }

    #[test]
    fn accepts_the_pinned_certificate_at_any_address() {
        let (certificate, key) = certificate();
        assert_eq!(connect(&certificate, &certificate, &key), Ok(()));
    }

    #[test]
    fn refuses_every_other_certificate() {
        let (ours, _) = certificate();
        let (other, key) = certificate();
        assert_eq!(
            connect(&ours, &other, &key),
            Err(CertificateError::UnknownIssuer.into())
        );
    }

    /// Anybody can copy a certificate off the wire. Without its key it is worth nothing.
    #[test]
    fn refuses_a_copy_of_the_certificate_without_its_key() {
        let (ours, _) = certificate();
        let (_, key) = certificate();
        assert_eq!(
            connect(&ours, &ours, &key),
            Err(CertificateError::BadSignature.into())
        );
    }
}
