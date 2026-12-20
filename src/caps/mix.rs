//! Matrices de mixage du navigateur (§5), tirées du catalogue. Sorties calculées en même temps
//! depuis les entrées d'origine. Calcul de référence seulement (la protection du volume
//! d'écoute est ailleurs). Même logique que mix.ts.
use super::Catalog;

#[derive(Debug, Clone, PartialEq)]
pub struct MixMatrix {
    pub inputs: Vec<String>,
    pub outputs: Vec<String>,
    /// Lignes : sorties ; colonnes : entrées.
    pub m: Vec<Vec<f64>>,
}

pub fn mix_matrix(from: &str, to: &str, c: &Catalog) -> Option<MixMatrix> {
    let e = c.audio_mix.iter().find(|x| x.from == from && x.to == to)?;
    let inputs = c.layouts.get(from)?.clone();
    let outputs = c.layouts.get(to)?.clone();
    if e.passthrough == Some(true) {
        let m = outputs
            .iter()
            .map(|o| {
                inputs
                    .iter()
                    .map(|i| if i == o { 1.0 } else { 0.0 })
                    .collect()
            })
            .collect();
        return Some(MixMatrix { inputs, outputs, m });
    }
    if let Some(via) = &e.via {
        let a = mix_matrix(from, via, c)?;
        let b = mix_matrix(via, to, c)?;
        let m = (0..b.outputs.len())
            .map(|r| {
                (0..a.inputs.len())
                    .map(|col| (0..b.inputs.len()).map(|k| b.m[r][k] * a.m[k][col]).sum())
                    .collect()
            })
            .collect();
        return Some(MixMatrix { inputs, outputs, m });
    }
    let mat = e.matrix.as_ref()?;
    let m = outputs
        .iter()
        .map(|o| {
            inputs
                .iter()
                .map(|i| mat.get(o).and_then(|r| r.get(i)).copied().unwrap_or(0.0))
                .collect()
        })
        .collect();
    Some(MixMatrix { inputs, outputs, m })
}

/// Mixe un bloc : un vecteur d'échantillons par canal d'entrée, dans l'ordre de la disposition.
pub fn mix_block(
    input: &[Vec<f32>],
    from: &str,
    to: &str,
    c: &Catalog,
) -> Result<Vec<Vec<f32>>, String> {
    let mx = mix_matrix(from, to, c).ok_or_else(|| format!("no mixing rule {from} -> {to}"))?;
    if input.len() != mx.inputs.len() {
        return Err(format!(
            "expected {} channels, got {}",
            mx.inputs.len(),
            input.len()
        ));
    }
    let n = input.first().map_or(0, Vec::len);
    if input.iter().any(|ch| ch.len() != n) {
        return Err("channels of unequal length".into());
    }
    Ok(mx
        .m
        .iter()
        .map(|row| {
            (0..n)
                .map(|s| {
                    let mut acc = 0.0f64;
                    for (k, &coef) in row.iter().enumerate() {
                        if coef != 0.0 {
                            acc += coef * input[k][s] as f64;
                        }
                    }
                    acc as f32
                })
                .collect()
        })
        .collect())
}
