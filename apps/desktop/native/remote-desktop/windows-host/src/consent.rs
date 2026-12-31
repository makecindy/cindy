use sha2::{Digest, Sha256};

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Consent {
    Session,
    Development,
    Installed(String),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Owner {
    Vacant,
    Current,
    Other,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Binding {
    Continue,
    Verify,
    Reject,
}

impl Consent {
    pub fn identity(user: &[u8], name: &str, certificate: &[u8; 32], product: &[u8]) -> String {
        let mut hash = Sha256::new();
        for part in [user, name.as_bytes(), certificate, product] {
            hash.update((part.len() as u64).to_le_bytes());
            hash.update(part);
        }
        format!("{:x}", hash.finalize())
    }

    pub fn parse(record: Option<&str>) -> Option<Self> {
        match record {
            None | Some("") => Some(Self::Session),
            Some("development") => Some(Self::Development),
            Some(line) => {
                let digest = line.strip_prefix("installed-v1:")?;
                (digest.len() == 64 && digest.bytes().all(|c| c.is_ascii_hexdigit()))
                    .then(|| Self::Installed(digest.to_owned()))
            }
        }
    }

    pub fn record(&self) -> String {
        match self {
            Self::Session => String::new(),
            Self::Development => "\ndevelopment".to_owned(),
            Self::Installed(digest) => format!("\ninstalled-v1:{digest}"),
        }
    }

    pub fn persistent(&self) -> bool {
        matches!(self, Self::Installed(_))
    }

    pub fn may_resume(&self, identity: &str) -> bool {
        matches!(self, Self::Installed(approved) if approved == identity)
    }

    pub fn binding(&self, owner: Owner, probe: bool) -> Binding {
        match owner {
            Owner::Current => Binding::Continue,
            Owner::Vacant if probe && self.persistent() => Binding::Verify,
            _ => Binding::Reject,
        }
    }

    pub fn keep_running(&self, owner_alive: Option<bool>, expired: bool) -> bool {
        self.persistent() || owner_alive.unwrap_or(!expired)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn existing_installations_never_gain_persistent_authorization() {
        for raw in [None, Some(""), Some("development")] {
            let consent = Consent::parse(raw).unwrap();
            assert!(!consent.persistent());
            assert!(!consent.may_resume(&"a".repeat(64)));
            assert!(consent.keep_running(Some(true), true));
            assert!(consent.keep_running(None, false));
            assert!(!consent.keep_running(None, true));
            assert!(!consent.keep_running(Some(false), false));
        }
    }

    #[test]
    fn only_the_enrolled_user_and_signed_product_match() {
        let identity = Consent::identity(b"user", "cindy.exe", &[1; 32], b"Cindy");
        let stored = Consent::Installed(identity.clone()).record();
        let consent = Consent::parse(stored.strip_prefix('\n')).unwrap();
        assert!(consent.may_resume(&identity));
        for other in [
            Consent::identity(b"other", "cindy.exe", &[1; 32], b"Cindy"),
            Consent::identity(b"user", "cindydev.exe", &[1; 32], b"Cindy"),
            Consent::identity(b"user", "cindy.exe", &[2; 32], b"Cindy"),
            Consent::identity(b"user", "cindy.exe", &[1; 32], b"Other"),
        ] {
            assert!(!consent.may_resume(&other));
        }
    }

    #[test]
    fn installed_consent_survives_shutdown_but_requires_the_same_identity() {
        let expected = "a".repeat(64);
        let entry = Consent::Installed(expected.clone()).record();
        let consent = Consent::parse(entry.strip_prefix('\n')).unwrap();
        assert!(consent.keep_running(None, true));
        assert!(consent.keep_running(Some(false), true));
        assert!(consent.may_resume(&expected));
        assert!(!consent.may_resume(&"b".repeat(64)));
    }

    #[test]
    fn only_a_probe_can_claim_a_vacant_persistent_service() {
        let installed = Consent::Installed("a".repeat(64));
        for consent in [&Consent::Session, &Consent::Development, &installed] {
            for probe in [false, true] {
                assert_eq!(consent.binding(Owner::Current, probe), Binding::Continue);
                assert_eq!(consent.binding(Owner::Other, probe), Binding::Reject);
            }
            assert_eq!(consent.binding(Owner::Vacant, false), Binding::Reject);
        }
        assert_eq!(installed.binding(Owner::Vacant, true), Binding::Verify);
        assert_eq!(
            Consent::Session.binding(Owner::Vacant, true),
            Binding::Reject
        );
        assert_eq!(
            Consent::Development.binding(Owner::Vacant, true),
            Binding::Reject
        );
    }

    #[test]
    fn corrupt_and_unknown_grants_are_rejected() {
        for raw in [
            "installed-v1:",
            "installed-v1:abcd",
            "development\nextra",
            "installed-v2:abcd",
        ] {
            assert!(Consent::parse(Some(raw)).is_none());
        }
        for bad in ["g".repeat(64), "b".repeat(65), "0".repeat(63)] {
            assert!(Consent::parse(Some(&format!("installed-v1:{bad}"))).is_none());
        }
    }
}
