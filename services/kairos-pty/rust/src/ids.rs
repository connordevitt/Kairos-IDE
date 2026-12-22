// Numbers that must not be mixed up. Each wrapper compiles to a plain u64.
macro_rules! id {
    ($(#[$doc:meta])* $name:ident) => {
        $(#[$doc])*
        #[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
        pub struct $name(pub u64);
    };
}
id!(/** One client connection. */ Cid);
id!(/** One terminal session row. */ Sid);
id!(/** One run of the model process. */ Generation);
