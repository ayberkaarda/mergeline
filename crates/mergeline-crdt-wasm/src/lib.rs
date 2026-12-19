//! WebAssembly bindings for [`mergeline_crdt`].
//!
//! Positions and lengths are UTF-16 code units, the same unit JavaScript strings
//! use. Updates and state vectors cross the boundary as `Uint8Array`s in the
//! binary format of the core crate.

use mergeline_crdt::{Doc, StateVector, Update};
use wasm_bindgen::prelude::*;

/// Number of `u32` fields per item returned by [`WasmDoc::items`].
pub const ITEM_STRIDE: usize = 8;

const FLAG_DELETED: u32 = 1;
const FLAG_HAS_LEFT: u32 = 2;
const FLAG_HAS_RIGHT: u32 = 4;

/// A text document replica.
#[wasm_bindgen]
pub struct WasmDoc {
    doc: Doc,
}

#[wasm_bindgen]
impl WasmDoc {
    /// Creates an empty document for `replica`. Replica ids must be unique among
    /// the replicas that edit the same document.
    #[wasm_bindgen(constructor)]
    pub fn new(replica: u32) -> WasmDoc {
        WasmDoc {
            doc: Doc::new(replica),
        }
    }

    /// The replica id.
    #[wasm_bindgen(getter)]
    pub fn replica(&self) -> u32 {
        self.doc.replica()
    }

    /// Visible length in UTF-16 code units.
    #[wasm_bindgen(getter)]
    pub fn length(&self) -> u32 {
        self.doc.len() as u32
    }

    /// Number of items including tombstones.
    #[wasm_bindgen(getter, js_name = itemCount)]
    pub fn item_count(&self) -> u32 {
        self.doc.item_count() as u32
    }

    /// Number of buffered updates parts waiting for their dependencies.
    #[wasm_bindgen(getter, js_name = pendingCount)]
    pub fn pending_count(&self) -> u32 {
        self.doc.pending_len() as u32
    }

    /// The visible text.
    pub fn text(&self) -> String {
        self.doc.text()
    }

    /// Inserts `text` at `pos` and returns the encoded update, or an empty
    /// array when nothing changed.
    pub fn insert(&mut self, pos: u32, text: &str) -> Vec<u8> {
        encode_change(self.doc.insert(pos as usize, text))
    }

    /// Deletes `len` units at `pos` and returns the encoded update, or an empty
    /// array when nothing changed.
    pub fn delete(&mut self, pos: u32, len: u32) -> Vec<u8> {
        encode_change(self.doc.delete(pos as usize, len as usize))
    }

    /// Encodes the state vector.
    #[wasm_bindgen(js_name = encodeStateVector)]
    pub fn encode_state_vector(&self) -> Vec<u8> {
        self.doc.state_vector().encode()
    }

    /// Encodes everything a replica with the given state vector is missing. An
    /// empty state vector yields the whole document.
    #[wasm_bindgen(js_name = encodeUpdateSince)]
    pub fn encode_update_since(&self, state_vector: &[u8]) -> Result<Vec<u8>, JsError> {
        let sv = StateVector::decode(state_vector).map_err(|e| JsError::new(&e.to_string()))?;
        Ok(self.doc.encode_update_since(&sv).encode())
    }

    /// Applies an encoded update from any replica.
    #[wasm_bindgen(js_name = applyUpdate)]
    pub fn apply_update(&mut self, update: &[u8]) -> Result<(), JsError> {
        self.doc
            .apply_update_bytes(update)
            .map_err(|e| JsError::new(&e.to_string()))
    }

    /// Items in document order, packed as [`ITEM_STRIDE`] numbers each:
    /// replica, seq, left replica, left seq, right replica, right seq, flags
    /// (1 deleted, 2 has left, 4 has right) and the UTF-16 code unit.
    pub fn items(&self) -> Vec<u32> {
        let items = self.doc.items();
        let mut out = Vec::with_capacity(items.len() * ITEM_STRIDE);
        for item in items {
            let mut flags = 0;
            if item.deleted {
                flags |= FLAG_DELETED;
            }
            let left = item
                .left
                .inspect(|_| flags |= FLAG_HAS_LEFT)
                .unwrap_or_default();
            let right = item
                .right
                .inspect(|_| flags |= FLAG_HAS_RIGHT)
                .unwrap_or_default();
            out.extend_from_slice(&[
                item.id.replica,
                item.id.seq,
                left.replica,
                left.seq,
                right.replica,
                right.seq,
                flags,
                u32::from(item.unit),
            ]);
        }
        out
    }
}

fn encode_change(update: Update) -> Vec<u8> {
    if update.is_empty() {
        Vec::new()
    } else {
        update.encode()
    }
}
