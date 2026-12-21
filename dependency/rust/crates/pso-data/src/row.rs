//! The rows of a result.

use std::sync::Arc;

use crate::error::DataError;
use crate::types::FromSql;
use crate::wire::Field;

/// One row: its values in text form, read by column name or position.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Row {
    fields: Arc<Vec<Field>>,
    values: Vec<Option<String>>,
}

/// A column reference: a name or a position.
pub trait ColumnIndex {
    /// The position of the column in `fields`, or the column described for an error message.
    ///
    /// # Errors
    /// The description of a column that is not in `fields`.
    fn locate(self, fields: &[Field]) -> Result<usize, String>;
}

impl ColumnIndex for &str {
    fn locate(self, fields: &[Field]) -> Result<usize, String> {
        fields.iter().position(|f| f.name == self).ok_or_else(|| self.to_owned())
    }
}

impl ColumnIndex for usize {
    fn locate(self, fields: &[Field]) -> Result<usize, String> {
        if self < fields.len() { Ok(self) } else { Err(format!("#{self}")) }
    }
}

impl Row {
    pub(crate) fn new(fields: Arc<Vec<Field>>, values: Vec<Option<String>>) -> Row {
        Row { fields, values }
    }

    /// The columns.
    pub fn fields(&self) -> &[Field] {
        &self.fields
    }

    /// The value of a column.
    ///
    /// # Errors
    /// [`DataError::Decode`] when the column does not exist or cannot be read as `T`.
    pub fn get<T: FromSql>(&self, column: impl ColumnIndex) -> Result<T, DataError> {
        let at = column
            .locate(&self.fields)
            .map_err(|column| DataError::Decode { column, message: "is not a column of the result".to_owned() })?;
        let field = &self.fields[at];
        T::from_sql(self.values.get(at).and_then(Option::as_deref), field.type_oid)
            .map_err(|message| DataError::Decode { column: field.name.clone(), message })
    }
}
