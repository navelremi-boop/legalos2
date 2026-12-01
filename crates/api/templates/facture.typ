// Modèle de la facture (PDF/A-3b Factur-X). Toutes les valeurs viennent de donnees.json : rien n'est écrit ici.
// La date du document est la date d'émission : deux compilations des mêmes données donnent les mêmes octets.
#let d = json("donnees.json")
#set document(
  title: d.titre,
  author: d.vendeur.nom,
  date: datetime(year: d.annee, month: d.mois, day: d.jour),
)
#set page(paper: "a4", margin: 2cm)
#set text(size: 10.5pt, lang: "fr")
#pdf.attach(
  "factur-x.xml",
  relationship: "alternative",
  mime-type: "text/xml",
  description: "Factur-X",
)

#let identifiants(p) = {
  if p.siren != none [SIREN #p.siren \ ]
  if p.tva != none [N° de TVA #p.tva \ ]
}

#grid(
  columns: (1fr, 1fr),
  gutter: 1.5cm,
  [
    *#d.vendeur.nom* \
    #d.vendeur.forme \
    #d.vendeur.adresse \
    #d.vendeur.code_postal #d.vendeur.ville \
    #identifiants(d.vendeur)
  ],
  [
    *Adressée à* \
    #d.acheteur.nom \
    #d.acheteur.adresse \
    #d.acheteur.code_postal #d.acheteur.ville \
    #identifiants(d.acheteur)
  ],
)

#v(1cm)

= #d.titre

Date d'émission : #d.emission \
Échéance : #d.echeance \
#if d.reference_origine != none [Avoir sur la facture n° #d.reference_origine \ ]
#if d.objet != none [Objet : #d.objet]

#v(0.5cm)

#table(
  columns: (1fr, auto),
  align: (left, right),
  stroke: 0.5pt,
  [*Désignation*], [*Montant HT (€)*],
  ..d.lignes.map(l => (
    [#l.libelle#if l.debours [ (débours, hors TVA)]],
    [#l.montant],
  )).flatten(),
)

#v(0.5cm)

#align(right)[
  Total HT (hors débours) : #d.total_taxable € \
  #if d.debours != none [Débours (hors TVA) : #d.debours € \ ]
  TVA #d.taux % : #d.tva € \
  *Total TTC : #d.ttc €* \
  #if d.deja_paye != none [Déjà réglé : #d.deja_paye € \ ]
  *Reste à payer : #d.reste €*
]

#v(1cm)

Règlement par virement à #d.vendeur.nom \
IBAN : #d.iban \
BIC : #d.bic \
#if d.mentions_paiement != none [#d.mentions_paiement]
