//! Asking WMI, for what Windows says nowhere else.

use std::time::{Duration, Instant};

use serde_json::{Map, Value, json};
use windows::Win32::Foundation::{RPC_E_TOO_LATE, VARIANT_TRUE};
use windows::Win32::System::Com::{
    CLSCTX_INPROC_SERVER, CoCreateInstance, CoSetProxyBlanket, EOAC_NONE, RPC_C_AUTHN_LEVEL_CALL,
    RPC_C_IMP_LEVEL_IMPERSONATE, SAFEARRAY,
};
use windows::Win32::System::Ole::{SafeArrayGetElement, SafeArrayGetLBound, SafeArrayGetUBound};
use windows::Win32::System::Rpc::{RPC_C_AUTHN_WINNT, RPC_C_AUTHZ_NONE};
use windows::Win32::System::Variant::{
    VARIANT, VT_ARRAY, VT_BOOL, VT_BSTR, VT_I2, VT_I4, VT_R4, VT_R8, VT_UI1,
};
use windows::Win32::System::Wmi::{
    IWbemClassObject, IWbemLocator, IWbemServices, WBEM_FLAG_CONNECT_USE_MAX_WAIT,
    WBEM_FLAG_FORWARD_ONLY, WBEM_FLAG_RETURN_IMMEDIATELY, WBEM_S_TIMEDOUT, WbemLocator,
};
use windows::core::{BSTR, Error, HSTRING, Result};

use crate::system::failed;

/// WMI's own numbers as numbers and text as text. What it has no word for is null.
fn value(from: &VARIANT) -> Value {
    unsafe {
        let held = &from.Anonymous.Anonymous;
        let inside = &held.Anonymous;
        match held.vt {
            VT_BSTR => json!((*inside.bstrVal).to_string()),
            VT_BOOL => json!(inside.boolVal == VARIANT_TRUE),
            VT_I2 => json!(inside.iVal),
            VT_I4 => json!(inside.lVal),
            VT_UI1 => json!(inside.bVal),
            VT_R4 => json!(inside.fltVal),
            VT_R8 => json!(inside.dblVal),
            array if array.0 == VT_ARRAY.0 | VT_I4.0 => numbers(inside.parray),
            _ => Value::Null,
        }
    }
}

fn numbers(array: *mut SAFEARRAY) -> Value {
    unsafe {
        let (Ok(first), Ok(last)) = (SafeArrayGetLBound(array, 1), SafeArrayGetUBound(array, 1))
        else {
            return Value::Null;
        };
        let read = |index: i32| {
            let mut number = 0i32;
            let into = (&raw mut number).cast();
            SafeArrayGetElement(array, &index, into)
                .ok()
                .map(|()| number)
        };
        (first..=last).filter_map(read).collect()
    }
}

fn connect(namespace: &str) -> Result<IWbemServices> {
    unsafe {
        let locator: IWbemLocator = CoCreateInstance(&WbemLocator, None, CLSCTX_INPROC_SERVER)?;
        let none = BSTR::new();
        let services = locator.ConnectServer(
            &BSTR::from(namespace),
            &none,
            &none,
            &none,
            WBEM_FLAG_CONNECT_USE_MAX_WAIT.0,
            &none,
            None,
        )?;
        CoSetProxyBlanket(
            &services,
            RPC_C_AUTHN_WINNT,
            RPC_C_AUTHZ_NONE,
            None,
            RPC_C_AUTHN_LEVEL_CALL,
            RPC_C_IMP_LEVEL_IMPERSONATE,
            None,
            EOAC_NONE,
        )?;
        Ok(services)
    }
}

fn row(object: &IWbemClassObject, fields: &[&str]) -> Value {
    let mut row = Map::new();
    for field in fields {
        let mut found = VARIANT::default();
        let read = unsafe { object.Get(&HSTRING::from(*field), 0, &mut found, None, None) };
        let read = if read.is_ok() {
            value(&found)
        } else {
            Value::Null
        };
        row.insert((*field).to_owned(), read);
    }
    Value::Object(row)
}

fn ask(namespace: &str, query: &str, fields: &[&str], longest: Duration) -> Result<Vec<Value>> {
    let end = Instant::now() + longest;
    let how = WBEM_FLAG_FORWARD_ONLY | WBEM_FLAG_RETURN_IMMEDIATELY;
    let services = connect(namespace)?;
    let list = unsafe { services.ExecQuery(&"WQL".into(), &query.into(), how, None) }?;
    let mut rows = Vec::new();
    loop {
        let left = end.saturating_duration_since(Instant::now()).as_millis() as i32;
        let mut next = [None];
        let mut count = 0;
        let said = unsafe { list.Next(left, &mut next, &mut count) };
        if said.0 == WBEM_S_TIMEDOUT.0 {
            return Err(Error::from_hresult(RPC_E_TOO_LATE));
        }
        said.ok()?;
        match next {
            [Some(object)] if count == 1 => rows.push(row(&object, fields)),
            _ => return Ok(rows),
        }
    }
}

/// `fields` of everything that `from` names, such as `Win32_Battery` or a class with a
/// condition behind it.
pub fn rows(
    namespace: &str,
    from: &str,
    fields: &[&str],
    longest: Duration,
) -> std::result::Result<Vec<Value>, String> {
    // Not `SELECT` with the fields: a class that lacks one would then answer nothing.
    ask(namespace, &format!("SELECT * FROM {from}"), fields, longest).map_err(failed("WMI"))
}
