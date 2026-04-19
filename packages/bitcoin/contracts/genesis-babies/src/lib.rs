//! Genesis Babies NFT Contract
//!
//! Smart contract for BitcoinBaby Genesis Babies NFT collection.
//! Runs on Charms Protocol v11 using SP1 zkVM.
//!
//! # Features
//! - Minting: Creates new NFTs with empty public inputs (genesis mint)
//! - Transfers: Simple NFT transfers are free (no contract check needed for tag 'n')
//!
//! # Contract Rules
//! - App must have NFT tag
//! - Public inputs must be empty for genesis minting
//! - Future: Token-gated minting, DNA-based trait verification

use charms_sdk::data::{check, App, Data, Transaction, NFT};

/// Main contract entry point
///
/// Validates NFT operations on the Genesis Babies collection.
///
/// # Parameters
/// - `app`: The application context (tag, identity, vk)
/// - `tx`: The transaction being validated
/// - `x`: Public inputs (must be empty for genesis mint)
/// - `w`: Private witness (unused for genesis mint)
pub fn app_contract(app: &App, _tx: &Transaction, x: &Data, _w: &Data) -> bool {
    // Verify this is an NFT app
    check!(app.tag == NFT);

    // Public inputs must be empty for genesis mint
    // (simple transfers of NFTs don't need app contract proofs
    // according to the Charms protocol, but genesis mint does)
    let empty = Data::empty();
    check!(x == &empty);

    true
}