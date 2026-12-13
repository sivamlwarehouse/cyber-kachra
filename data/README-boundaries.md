# Constituency boundary data: DRAFT, not verified

`ward-constituency-draft.json`, `ward-constituency-review.csv` and `ghmc-constituencies-draft.geojson` are a
**first draft** of which assembly constituency each GHMC ward belongs to. **Nothing in the app reads them.**
Do not use them to attribute a site to an MLA until they have been reviewed.

## Where they come from

Built by `npm run constituencies:draft -- <file>` from the Esri India Living Atlas layer "Telangana Assembly
Boundaries 2023". That layer has no stated license or provenance and is not verified against the Election
Commission / Delimitation Commission order. Each ward is assigned to the constituency covering the largest share of
its area (grid-sampled).

## Known problems

- About half the wards are split between constituencies (status `review`).
- Spot checks found clear errors: the Musheerabad ward lands in Sanathnagar, Ameerpet in Jubilee Hills, and a third
  of the Uppal ward in "Medchal". Some `ok` rows are probably wrong too, so spot check those as well.
- Six official ward numbers have no polygon in `ghmc-wards.geojson` (3, 4, 11, 13, 31, 113) and ward 37 has two.
- The ward polygons are an old (2018) OpenStreetMap extract and GHMC has proposed going from 150 to 300 wards.
- MLA names are deliberately not included. They need their own verified source.

## How to review

1. Open `ward-constituency-review.csv`.
2. For each row, check the proposed constituency against the official map
   (https://ceotelangana.nic.in/MAPS_NEW/Telangana%20State%20Assembly%20Constituency%20Map.pdf), or against the GHMC / DEO
   Hyderabad records if you can get them. Start with the `review` rows.
3. Fill `VERIFIED_constituency` (and `VERIFIED_by`, `notes`) for every ward. Where a ward genuinely straddles two
   constituencies, write both and say so in `notes`: sites inside that ward then need a point-in-polygon check, which
   needs better boundaries.
4. The fix for good is an official boundary file or an official ward-to-constituency list from the Hyderabad district
   election officer or GHMC's GIS cell.
