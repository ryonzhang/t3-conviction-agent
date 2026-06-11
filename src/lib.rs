wit_bindgen::generate!({
    world: "tenant-conviction",
    path: "wit",
    additional_derives: [
        serde::Deserialize,
        serde::Serialize,
    ],
    generate_all,
});

mod mandate;
mod trade;

struct Component;

#[cfg(target_arch = "wasm32")]
impl exports::z::tenant_conviction::contracts::Guest for Component {
    fn execute_trade(
        req: exports::z::tenant_conviction::contracts::GenericInput,
    ) -> Result<Vec<u8>, String> {
        let input = req.input.ok_or("execute-trade: missing input")?;
        trade::execute_trade(&input)
    }

    fn get_mandate(
        req: exports::z::tenant_conviction::contracts::GenericInput,
    ) -> Result<Vec<u8>, String> {
        let _ = req;
        mandate::get_mandate()
    }

    fn set_mandate(
        req: exports::z::tenant_conviction::contracts::GenericInput,
    ) -> Result<Vec<u8>, String> {
        let input = req.input.ok_or("set-mandate: missing input")?;
        mandate::set_mandate(&input)
    }
}

#[cfg(target_arch = "wasm32")]
export!(Component);
