use crate::{consent::Consent, naming::Installation, security, win::*};
use sha2::{Digest, Sha256};
use std::{mem, path::Path, ptr, slice};
use windows_sys::Win32::{
    Foundation::*,
    Security::{WinTrust::*, *},
    Storage::FileSystem::*,
    System::{SystemServices::SECURITY_MANDATORY_MEDIUM_RID, Threading::*},
};

fn signer(path: &Path, file: &Handle) -> Result<[u8; 32]> {
    let path = wide(path.to_str().ok_or_else(error)?);
    let mut info = WINTRUST_FILE_INFO {
        cbStruct: mem::size_of::<WINTRUST_FILE_INFO>() as u32,
        pcwszFilePath: path.as_ptr(),
        hFile: file.0,
        pgKnownSubject: ptr::null_mut(),
    };
    let mut trust = WINTRUST_DATA {
        cbStruct: mem::size_of::<WINTRUST_DATA>() as u32,
        dwUIChoice: WTD_UI_NONE,
        dwUnionChoice: WTD_CHOICE_FILE,
        Anonymous: WINTRUST_DATA_0 { pFile: &mut info },
        dwStateAction: WTD_STATEACTION_VERIFY,
        dwProvFlags: WTD_CACHE_ONLY_URL_RETRIEVAL | WTD_DISABLE_MD2_MD4,
        ..unsafe { mem::zeroed() }
    };
    let mut action = WINTRUST_ACTION_GENERIC_VERIFY_V2;
    let verify = |action: &mut _, trust: &mut WINTRUST_DATA| unsafe {
        WinVerifyTrust(INVALID_HANDLE_VALUE, action, ptr::from_mut(trust).cast())
    };
    let result = if verify(&mut action, &mut trust) == 0 {
        validated_signer(&trust)
    } else {
        denied()
    };
    trust.dwStateAction = WTD_STATEACTION_CLOSE;
    verify(&mut action, &mut trust);
    result
}

fn validated_signer(trust: &WINTRUST_DATA) -> Result<[u8; 32]> {
    unsafe {
        let provider = WTHelperProvDataFromStateData(trust.hWVTStateData);
        if provider.is_null() {
            return denied();
        }
        let signer = WTHelperGetProvSignerFromChain(provider, 0, 0, 0)
            .as_ref()
            .ok_or_else(error)?;
        if signer.dwError != 0 || signer.csCertChain == 0 || signer.pasCertChain.is_null() {
            return denied();
        }
        let cert = (*signer.pasCertChain).pCert.as_ref().ok_or_else(error)?;
        if cert.pbCertEncoded.is_null() || cert.cbCertEncoded == 0 {
            return denied();
        }
        Ok(Sha256::digest(slice::from_raw_parts(
            cert.pbCertEncoded,
            cert.cbCertEncoded as usize,
        ))
        .into())
    }
}

fn user_identity(client: &Handle) -> Result<Vec<u8>> {
    let token = token(client.0)?;
    let mut data = [0usize; 128];
    let mut size = 0;
    let read = |kind, data: &mut [usize; 128], size: &mut u32| unsafe {
        GetTokenInformation(
            token.0,
            kind,
            data.as_mut_ptr().cast(),
            mem::size_of_val(data) as u32,
            size,
        ) != 0
    };
    unsafe {
        if !read(TokenIsAppContainer, &mut data, &mut size)
            || data[0] != 0
            || !read(TokenIntegrityLevel, &mut data, &mut size)
        {
            return denied();
        }
        let label = (*data.as_ptr().cast::<TOKEN_MANDATORY_LABEL>()).Label.Sid;
        if label.is_null() || IsValidSid(label) == 0 {
            return denied();
        }
        let count = *GetSidSubAuthorityCount(label);
        if count == 0
            || *GetSidSubAuthority(label, u32::from(count - 1))
                < SECURITY_MANDATORY_MEDIUM_RID as u32
        {
            return denied();
        }
        if !read(TokenUser, &mut data, &mut size) {
            return denied();
        }
        let sid = (*data.as_ptr().cast::<TOKEN_USER>()).User.Sid;
        if sid.is_null() || IsValidSid(sid) == 0 {
            return denied();
        }
        Ok(slice::from_raw_parts(sid.cast::<u8>(), GetLengthSid(sid) as usize).to_vec())
    }
}

fn product_name(path: &Path) -> Result<Vec<u8>> {
    let path = wide(path.to_str().ok_or_else(error)?);
    let length = unsafe { GetFileVersionInfoSizeW(path.as_ptr(), ptr::null_mut()) };
    if !(1..=1024 * 1024).contains(&length) {
        return denied();
    }
    let mut data = vec![0u8; length as usize];
    if unsafe { GetFileVersionInfoW(path.as_ptr(), 0, length, data.as_mut_ptr().cast()) } == 0 {
        return denied();
    }
    let query = |field: &str, width: usize| -> Result<&[u8]> {
        let mut value = ptr::null_mut();
        let mut count = 0;
        if unsafe {
            VerQueryValueW(
                data.as_ptr().cast(),
                wide(field).as_ptr(),
                &mut value,
                &mut count,
            )
        } == 0
        {
            return denied();
        }
        let offset = (value as usize)
            .checked_sub(data.as_ptr() as usize)
            .ok_or_else(error)?;
        let size = (count as usize).checked_mul(width).ok_or_else(error)?;
        data.get(offset..)
            .and_then(|bytes| bytes.get(..size))
            .ok_or_else(error)
    };
    let translation = query(r"\VarFileInfo\Translation", 1)?;
    let [l1, l2, c1, c2, ..] = translation else {
        return denied();
    };
    let name = query(
        &format!(r"\StringFileInfo\{l2:02x}{l1:02x}{c2:02x}{c1:02x}\ProductName"),
        2,
    )?;
    if name.len() <= 2 {
        return denied();
    }
    Ok(name.to_vec())
}

fn inspect(client: &Handle) -> Result<(String, [u8; 32])> {
    let user = user_identity(client)?;
    let path = image(client.0)?;
    let file = read_lock(&path)?;
    let certificate = signer(&path, &file)?;
    let product = product_name(&path)?;
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(error)?
        .to_ascii_lowercase();
    if !matches!(name.as_str(), "cindy.exe" | "cindydev.exe")
        || unsafe { WaitForSingleObject(client.0, 0) } != WAIT_TIMEOUT
        || image(client.0)? != path
    {
        return denied();
    }
    Ok((
        Consent::identity(&user, &name, &certificate, &product),
        certificate,
    ))
}

pub fn enroll(installation: &Installation, pid: u32) -> Result<String> {
    let (client, _) = security::authorize_client(pid, &installation.install, false)?;
    let (identity, certificate) = inspect(&client)?;
    let host = std::env::current_exe()?;
    if !security::same_file(&host, &installation.bootstrap())
        || signer(&host, &read_lock(&host)?)? != certificate
    {
        return denied();
    }
    Ok(identity)
}

pub fn verify(client: &Handle, consent: &Consent) -> Result<()> {
    if !consent.may_resume(&inspect(client)?.0) {
        return denied();
    }
    Ok(())
}
