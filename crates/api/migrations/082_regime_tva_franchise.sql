-- F16 : régime de TVA du cabinet (normal ou franchise en base, art. 293 B du CGI).

ALTER TABLE identite_cabinet
    ADD COLUMN regime_tva TEXT NOT NULL DEFAULT 'normal';

ALTER TABLE identite_cabinet
    ADD CONSTRAINT identite_cabinet_regime_tva_check
    CHECK (regime_tva IN ('normal', 'franchise'));
