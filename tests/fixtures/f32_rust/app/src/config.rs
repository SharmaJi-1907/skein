pub struct Settings {
    pub name: String,
}

impl Settings {
    pub fn default() -> Self {
        Settings { name: String::new() }
    }

    pub fn validate(&self) {}
}

pub enum Mode {
    Fast,
    Slow,
}

fn pick(_m: Mode) {}

pub fn load() -> Settings {
    let s = Settings::default();
    s.validate();
    pick(Mode::Fast);
    helper();
    s
}

fn helper() {}

#[cfg(feature = "extra")]
pub fn extra() {
    helper();
}
