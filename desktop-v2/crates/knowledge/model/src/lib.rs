//! Local knowledge UI protocol. Only the trusted owner UI may use management operations.
pub mod records;
use serde::{Deserialize, Serialize};

pub const PAGE_SIZE: usize = 40;
pub const MAX_BODY_BYTES: usize = 512 * 1024;
pub const MAX_BATCH_BYTES: usize = 3 * 1024 * 1024;
pub const MAX_ITEMS: usize = 200;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum Op {
    List {
        filter: Filter,
        query: String,
        offset: usize,
    },
    Open {
        id: i64,
    },
    Capture(Draft),
    Sync {
        source: String,
        items: Vec<Draft>,
    },
    Edit {
        id: i64,
        draft: Draft,
    },
    Change {
        id: i64,
        action: Action,
    },
    Version {
        id: i64,
        version: i64,
    },
    Citation {
        id: i64,
        version: i64,
    },
    Ask {
        conversation: Option<i64>,
        question: String,
    },
    Chats,
    Chat {
        id: i64,
    },
    DeleteChat {
        id: i64,
    },
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Filter {
    #[default]
    All,
    Review,
    Draft,
    Published,
    Paused,
    Private,
    Favorite,
    Archived,
    Trash,
    /// Only the currently eligible published revision can match.
    Search,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Action {
    Submit,
    Withdraw,
    Publish,
    Pause,
    Resume,
    Private(bool),
    Favorite(bool),
    Archive,
    Trash,
    Restore,
    /// Discard the pending revision and return to the published version.
    Reject,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
pub struct Draft {
    pub title: String,
    pub body: String,
    pub category: String,
    pub tags: Vec<String>,
    /// Required only for Sync. A relative source key, never a path to open.
    pub reference: String,
    pub private: bool,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
pub struct View {
    pub cards: Vec<Card>,
    pub total: usize,
    pub offset: usize,
    pub selected: Option<Card>,
    /// An explicit revision is always a read-only snapshot, even after rejection.
    #[serde(default)]
    pub historical: bool,
    pub versions: Vec<Version>,
    pub timeline: Vec<Event>,
    pub conversations: Vec<Conversation>,
    pub chat: Option<Chat>,
    pub notice: String,
    pub sync: Option<SyncStats>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Card {
    pub id: i64,
    pub version: i64,
    pub published: Option<i64>,
    pub title: String,
    /// Only populated in View.selected.
    pub body: String,
    pub summary: String,
    pub category: String,
    pub tags: Vec<String>,
    pub source: String,
    pub reference: String,
    pub review: bool,
    pub private: bool,
    pub favorite: bool,
    pub paused: bool,
    pub archived: bool,
    pub trashed: bool,
    /// Unix seconds.
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Version {
    pub version: i64,
    pub title: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Event {
    pub id: i64,
    pub version: i64,
    pub label: String,
    pub created_at: i64,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
pub struct SyncStats {
    pub added: usize,
    pub updated: usize,
    pub unchanged: usize,
    pub skipped: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Conversation {
    pub id: i64,
    pub title: String,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Chat {
    pub id: i64,
    pub summary: String,
    /// Latest three turns, oldest first.
    pub turns: Vec<Turn>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Turn {
    pub question: String,
    pub answer: String,
    pub citations: Vec<Citation>,
    pub created_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Citation {
    pub id: i64,
    pub version: i64,
    pub title: String,
    pub excerpt: String,
}
