pub const PUBLIC_KEY_LEN: usize = 32;
pub const HASH_LEN: usize = 32;
pub const TAG_LEN: usize = 16;

pub trait Crypto {
    type Ephemeral;
    type Key;

    const CIPHER: &'static str;
    const HASH: &'static str;

    fn static_public(&self) -> [u8; PUBLIC_KEY_LEN];
    fn generate_ephemeral(&self) -> (Self::Ephemeral, [u8; PUBLIC_KEY_LEN]);
    fn dh_static(&self, peer: &[u8; PUBLIC_KEY_LEN]) -> Option<[u8; PUBLIC_KEY_LEN]>;
    fn dh_ephemeral(&self, secret: &Self::Ephemeral, peer: &[u8; PUBLIC_KEY_LEN]) -> Option<[u8; PUBLIC_KEY_LEN]>;
    fn hash(&self, parts: &[&[u8]]) -> [u8; HASH_LEN];
    fn hmac(&self, key: &[u8; HASH_LEN], parts: &[&[u8]]) -> [u8; HASH_LEN];
    fn key(&self, bytes: &[u8; HASH_LEN]) -> Self::Key;
    fn seal(&self, key: &Self::Key, nonce: u64, ad: &[u8], buffer: &mut [u8]) -> [u8; TAG_LEN];
    fn open(&self, key: &Self::Key, nonce: u64, ad: &[u8], buffer: &mut [u8], tag: &[u8; TAG_LEN]) -> bool;
}

macro_rules! forward_crypto {
    ($($target:ty),*) => {$(
        impl<T: Crypto + ?Sized> Crypto for $target {
            type Ephemeral = T::Ephemeral;
            type Key = T::Key;
            const CIPHER: &'static str = T::CIPHER;
            const HASH: &'static str = T::HASH;

            fn static_public(&self) -> [u8; PUBLIC_KEY_LEN] {
                (**self).static_public()
            }
            fn generate_ephemeral(&self) -> (Self::Ephemeral, [u8; PUBLIC_KEY_LEN]) {
                (**self).generate_ephemeral()
            }
            fn dh_static(&self, peer: &[u8; PUBLIC_KEY_LEN]) -> Option<[u8; PUBLIC_KEY_LEN]> {
                (**self).dh_static(peer)
            }
            fn dh_ephemeral(&self, secret: &Self::Ephemeral, peer: &[u8; PUBLIC_KEY_LEN]) -> Option<[u8; PUBLIC_KEY_LEN]> {
                (**self).dh_ephemeral(secret, peer)
            }
            fn hash(&self, parts: &[&[u8]]) -> [u8; HASH_LEN] {
                (**self).hash(parts)
            }
            fn hmac(&self, key: &[u8; HASH_LEN], parts: &[&[u8]]) -> [u8; HASH_LEN] {
                (**self).hmac(key, parts)
            }
            fn key(&self, bytes: &[u8; HASH_LEN]) -> Self::Key {
                (**self).key(bytes)
            }
            fn seal(&self, key: &Self::Key, nonce: u64, ad: &[u8], buffer: &mut [u8]) -> [u8; TAG_LEN] {
                (**self).seal(key, nonce, ad, buffer)
            }
            fn open(&self, key: &Self::Key, nonce: u64, ad: &[u8], buffer: &mut [u8], tag: &[u8; TAG_LEN]) -> bool {
                (**self).open(key, nonce, ad, buffer, tag)
            }
        }
    )*};
}

forward_crypto!(&T, alloc::sync::Arc<T>, alloc::rc::Rc<T>);
