// Weinzierl et al. (2018), doi:10.1121/1.5053113, depositonce-5861.2.
// Table I descriptive columns: ff max, pp min, ff mean, pp mean (null = unreported).
export const TABLE_I = {
  Violin_historical: [95,56,90,62],
  Violin_modern: [95,52,91,56],
  Viola_historical: [94,57,91,62],
  Viola_modern: [97,53,93,62],
  Cello_historical: [102,57,96,62],
  Cello_modern: [97,63,93,70],
  Double_bass_historical: [100,66,96,73],
  Double_bass_modern: [100,56,96,70],
  Baroque_traverse_flute_historical: [101,69,null,null],
  Keyed_flute_historical: [106,68,101,84],
  Transverse_flute_modern: [105,77,101,89],
  Romantic_oboe_historical: [99,78,94,83],
  Classic_oboe_historical: [100,81,97,86],
  Oboe_modern: [101,80,99,84],
  English_horn_modern: [101,79,null,null],
  Basset_horn_historical: [102,59,null,null],
  Clarinet_historical: [105,57,97,65],
  Clarinet_modern: [110,53,102,69],
  Bass_clarinet_modern: [102,65,null,null],
  Baroque_bassoon_historical: [98,77,null,null],
  Classic_bassoon_historical: [101,82,99,86],
  Bassoon_modern: [104,82,101,86],
  Contrabassoon_modern: [98,80,94,85],
  Dulcian_historical: [98,77,null,null],
  Natural_horn_historical: [111,74,107,86],
  French_horn_modern: [114,71,112,85],
  Natural_trumpet_historical: [107,81,104,83],
  Trumpet_modern: [112,74,107,83],
  Alto_trombone_historical: [104,67,null,null],
  Tenor_trombone_historical: [106,79,106,78],
  Tenor_trombone_modern: [113,68,112,82],
  Bass_trombone_historical: [109,78,null,null],
  Bass_trombone_modern: [112,72,null,null],
  Tuba_modern: [122,71,null,null],
  Alto_saxophone_modern: [111,82,null,null],
  Tenor_saxophone_modern: [113,82,null,null],
  Timpani: [108,60,null,null],
  Pedal_timpani: [108,58,null,null],
  Double_action_harp_modern: [91,54,null,null],
  Acoustic_guitar_modern: [88,59,null,null],
} as const

// Modern grids incl. Soprano. Each endpoint: first MIDI, consecutive 12-bit
// pairs (power * 32, alpha440 * 100 + 1500), sparse ordinary (offset, power).
// Independent source grids interpolated at integer MIDI before quantization.
export const RADIATION = {
  'strings.violin': [41,[55,"gfYufUbhdJc-cwcDfFeHhSfNhviveufheQeGcHfHbWfrcfe5aXd0b6fwcqfXbigTd2idgkkMcvh-aDgna2ipciiYduiCbojSbAkIcclhapi-btk5bkkzbdl2bkkQa7kQbTkhaZkpdCnMazlDbqmX",""],[55,"r_V_roW9psXJr4ZIuobivpd6vLeVsxdUsgbMsgaurCaLrdbwpmXZrxblorZ1sDdUtzfLuygAtRghprcxqUeTt6cysTdNrAdJsneStDhEqSdVsogbrEhWsDgrrtg9rRfnq3dgpZeTrZgAqXfWqHg2",""]],
  'strings.viola': [42,[48,"jLandUdWkBdHdPdHlAdhnBeSe6d9ifbKgyfWmwhciahelcjOkHgfglgthad3gdfWjegAk2gVh8iAhDenj7kTkqivi7hFiqfjiVfsjBj4iwiOh8jqgzhgjUjrkcluiFkEickgiImpjkl6jimOhslmilk_hQlNikmMh1kvhZkQgpkkkRpgkApjhalejflfj_mxkBoEiNixjclHitmfjhnLkTvo","AAeQACdMAEdOAFe-AHfTAIg0AJhvAKiDALh0AMf8ANe9AOf2AQgCARhXASg4ATfRAUhiAVh4AWg5AXfMAYgAAZhbAaf9"],[48,"tCVisgWxr4WxrrWkrnYwsEYhurZ_sVaLvFcbuJe0vOc6tdb-q9aDsCbor_bEs9bcsKcksvdNt1eDqxcNvqesvBejubc8r4cqrTcCu-gmtmd8uDfgt0flu1fwwUgiuUgztwg7tJfLtPgAtdfkrYfysafXqwfTrLgNsKh2tGiSr6iutfjMrjjrsDk3sqj7sKi_r_kTrflJrZk3q7hapXiRpPpW","AAsNACsBAEsPAFspAHtOAJu_ALuEAMsZAOsKAQstARtdATsxAVwnAXtZAYsp"]],
  'strings.cello': [43,[36,"ixaqikZVhneKj4eglnfskPg3mHjZl4dNlIg2heePilgciVhMhuhNj2giiVfxk4jSmpimkTgGkVi-hQfMi4f8kJeGjvgViRgyhSerkkjigefah3g5jPifjqkMk2lUhZhTkTlWfbhJhzjlgzlWhVlnkAo9hbmNgcnvgJnOi8pmiXndgjpLhsqDi6rHgtndg6m2hEoRhsorfbm8gSnXhnoGhAqthWp-gKnn",""],[36,"tZXMuEWdtCY7uIYwvScEuZbvvCeUvmcyvpcDuYbJtlbutsb5sPbWuOcNvhcyvvedwpgntVdkuCfLsWcCuKdVttb7uacHsfapsZZfuqdytDbQs-cvtEbuu8ekuie3sscuuYd_rycnt5fTs4e6sVe0ugiEsrgqrnhitThmtFjeuLjGrZg4s-i5qbizqcibtDivr6i_rtiFqXiyq5iPryjzqWkSrEjFpAiG",""]],
  'strings.contrabass': [44,[22,"lCazlCbClCbQlCbelCbtlCb7lCcKmBcYlBcxjpf2kwfHoIeYlJfdjuhNkuj4nhmkmejmk9lqlJjpjmjnkSjAkCiYlZiRlKhAkZhKjJiHjvjkiWfjipjOg-iBh9jCheidkwkFhEigfnidgaizfohSeijzgaiEepiyfwi0frlbfwk7fNluf4lwgTlyfxmQhNkwe6lEgBllh3mZfLkffGlGeslu","AAl2ABl2ACl2ADl2AEl2AFl2AGl2AHnHAIl2AJkQAKluALpQAMmOANkLAOkXAPnOAQmgARj6ASlaATh_AUjZAViFAWhuAXgmAYiPAZg1AaihAbgzAch_AdgnAeg-Afh8AgmGAhiQAigYAjhYAkgkAlfIAmhiAnfZAog_ApgzAqg-ArfuAsg_AthiAug9AvilAwgHAxhLAyjPAzgS"],[28,"t4ZOsyZEtcbOuXadvFbuxAc-t6b6uMeet3e-vdiRusfBtHgMrydvssfXtBgfuKeIutf2tneLupgAtMeMtTd_sLdhsIfDqzdPshgXrXg0s8hjs9hhq2furUhjpAftqpheq3f3pifDpKhLp5ipoqh-qJi_rNi-prjHrCjXpwjnqHjUp0jBpni3ppispIiko1h4pWh4","AAukABtuACukADvJAEwKAFySAHvEAIuqAJwZAKudALtrANtRAOt5APtHAQvNARsLASvvATsrAUtlAVrkAWsKAXq9AYtgAZr7AatyAbtzAcryAdseAep-AfrtAgr5AhpnAio-AjrEAkpIAlrJAmsVAnrCAosJApq2AqrEArrNAsqyAtq-"]],
  'wind.flutes.flute': [74,[59,"oigWoHf0nziCm5kooijApJjlpjjspmk-p9mxqvosqGpup6qMqipuqzrFq_r1qfr5rwryqxtirirXsApfsbsFrqpLsDshsMsgsap8snnYtboztMqfuNp0uip_uJsjuir-tsrZsyt2sNseuPuuvZv1uQs6urs4u3qj",""],[59,"qAbGqMZyqZckrLcqq7f-qggtrRgesXgasNhTtBhusokIt1lDt4mut2oJt3o5tZq4tirLszryuEsHvOrWu6rmv4rSvlqPwXqtwepTwtpOwYpow9paxsoczWqnx7rszZqO0EowzUrF0Roe0-pi",""]],
  'wind.reed.oboe': [69,[58,"qacqqgc3r8dlpkdhqae_rIgTqshgqOh6o7hkoWhgopgEoskvqej-oQkvorkjpsqfr6rRrnsUrutSqutgoUtVp0uvpFtlrOs0pysKqGtnpQseqyvhqxvDrcw6tDvKqgtrsjtA","AHq2"],[58,"wUY4wdZpwyYBvnZ-v6alwWazwua8wcbvwCbfvSa2vuY-v3bFxNb3u2cSuRdWwZgHxLiUyPjWyZihxhlfxglLwXmyw0pWxjp2wtqUvNphu-olwsn6w2o5xRm6wzopwvm2xWoAylnmymn8yuoT","ATyQ"]],
  'wind.reed.english-horn': [70,[52,"swfGsagKrodasJeZsCg6rYkTrCjXpLg2o3iLosiyn4jDozkno7lQpTkArDojsyqjsAssrhr3r_s2pjqRoIp-pZo6p1sWqhscqVsyofsDrVuko2slrVvbrEt8olrP",""],[52,"w3edxUduwYbZv7ckwQcqwZeAwMeLu8b7vWdpuXddt2f9uEf8uFgRu7c6vji-xHhkxRlpydlhyOj2wWgOwsikvmkCvqmqu4nrvnoqt7juu1oTvgnCwXn1yLo2vYmD",""]],
  'wind.reed.clarinet': [72,[50,"lCoum0l9fpjkhilohYlMhdkohYkniHgjaeildGkShGkyhUmHijmkivkohVj0frk7hni4eOiZdrmJlzp5jmmakHn1cwh7hRlAlDo-mHrQibmDj_nWlSpKqxwrjhnIfCj1n8tEqXwPpLvhrLyvocxImKwBpy0nr32ers1Wsz3OmizytY3yvQzf",""],[50,"xQWtwjWuwiXFvzX2vxWuv6WlwGWOwlVnxXVOwsW4xDZSwqZexPaQxTamxzbax1cfxwbFyWcsxibxyPdNxtaKxicExlbwxTd9yOdBzAdIzAd_zcegzGgv0UiU0RjY01jj0YmO09kG1wl81Hkb1olC2HlI0llN1_nE2dm-1xlg29mf2Xnk2Ooa",""]],
  'wind.reed.bass-clarinet': [null,[34,"hkkBjEiri2kHjBjfjnlxiKlYitl4jAmjiClKj7mPjImAinl5kmnZkVoQjSnkjjnsjmoBkzpGkKnimZorgljukyoFl8pklwpeodqBoaqLllo8ngqqmhpHnepznCrMnTrfmmqZmlqyn5r2lCo4pWtkslsXptsroyvCp2vlonu3",""],[34,"uDYHtnattZavtoamuQbWufbSuzaVvTbVvKbvvhbsvebIvebFwgZwv6ZWv6X8v7XVwTVzwiVMv3WhwRXMwmXqwgYFxAYJwrZtxAaDxPazxma5xbb2xicAxldjxldUyScKyUe1yZdEyzdAzSbgykdAzRdayBeYwihtxWhdxmic",""]],
  'wind.reed.bassoon': [71,[34,"qYWWqWUtpxWIqKVKp7Z2qDXQsBYQrqYVsPWLrzb0rWdfsqZwsueXsrdzrKgmsTjWr8elr7kasoiRrOjfsCogqOoyqymytEpvulqBsBsGsPrfsfs8rNvOq6rjrUurqvttr6vDqEvZpTpHqGqerSuGqosarOtbrfuNqUuvtruIt8qy",""],[34,"uFVsuvT8vRVAwWT0wFUzvOWaxHWiwkYOwMXJxxYaw-ZaxnYdw4ZXw5ZpxpY9xqbSxxamyob2ylcIyMctyoeAyhgKxEgAy-iry-iVy7kqy-kjydkzy4m7xylGyklrzBmTzxlZz_nRwnkpzjjlzWmszHlqyNkUzHmXy_mayYmfxWj_",""]],
  'wind.reed.contrabassoon': [null,[22,"pYVDqdTDrCTwqYTNq2WAq1Swq-WfqXVzqWTNpyY2pZZIpZWHoOZWoTZFoRYuoWYXo4Zlpbayo0cApUcSn7d_qTftrNhJpch3q8kipijroBkOodkyqHkZpSnDptpRqJm1",""],[22,"upU_vYTLvRTsukSzu4TZvCT-uxUvuXUhvVR7uPYruMX8u9WWuNYhuQV1tpX7uAXHuVZBuwYJvBZovBWZvQZbwaYrw1bkwHbWwccTwOdlvKeKvgdpv1dvwLd0",""]],
  'brass.horn': [61,[37,"nTVqnTWfljXUmWYrmrYTnZYpoBY_n6Z_n_bDoecemYgclljGmGj2n4kvoAmdnDmxpOnho3phpqtSqaqeqJqxrHrbq7xwrZvXrywNsAvVtDtDsHv3tOthtTtNuDtsuAs7uuszvOtBunuLv8s8vqsswGtEwDsDvjqjwRpmwKs9x6tt","APowAbslAivq"],[38,"w9SMyERTyYR7zVSCzWSxzuSayrTMzdSoz8UUyrVTzUVf0MW50aXW0zYnzvZt2AZ11Yad1jam1-bF16cF2sdB1vcf2UdC19ez2xff25en1Ggg3Sfe2sgr3QgF3Zhc3wgu39g_2ahq4qki3ikL3qi_32lF4inr5DoU4FnD","AO1YAa2xAh34"]],
  'brass.trumpet': [57,[54,"lNjMome5mokcoDlMoUkXn3l-qHkNn_sgoJnum-mfoPrto0p7owpmoaudpjwTp5sXokv5pPuiqQt6q2vNrixPsJwgrhvQr-xnsbwLuMwiuywlvbxcvwwrvdxTwjxlwJykxxzBx4yMxexXwVx7",""],[54,"yVWnyGY3ypZ4yHatyhZ6yzZpzfaNzJabzYZsz_Zj0IZ906aP1EaO0cbT0ebb0rbN1TcN08eA14e016eZ1qc_2NdS3Qff22gC29fD2Qhv2Zhw2QhQ2ijf26if3Ylr3wlL37jy4Tkt28pW2etS",""]],
  'brass.trombone.tenor': [58,[31,"iGcSi2cGiscakCdUjvc3jbcbi3dZi7hBkfhGjViyjnkilIfvmGf4mOkpmljpmZltkynrlrlRkkpnlpmBmXpAmnpCmErtmSrpnXsTn4tHoAvFnyt8mxu4nTuonMvvpSuVoHwKpZyCpjwwqpyQrTvUrVwDr_vkqfucsTtssYvMtmuGs4sutPuht9sWuysn",""],[31,"yUSdypSVy7SWzjRrzTRzzER8zXRuziSB0ASG00Rp0ZSs09S41mS72HTY2EUe2dUH2LVT2LVq2eV82iWf2uXJ25XJ2qYN2eZT2gaF25a73Aba3fbK2zbJ3HbS3zaw3YcA3_bx4gdF4scI4Gcs4FeA3xgS3yjp3EhM2tlZ18nX1-oJ2ZsT2As70Jra0xsH",""]],
  'brass.trombone.bass': [null,[28,"moVMkgWRmMWkmLXoltYsl4aTmBZfluczmXaJmVbolFbVlWcKlVfklvfEk9hhmOiNldlQkQnEmrkWmBlOllnTmFoomop3nVq0mzrcoMrImFsel5tNn-uMpNukpNuzn3uvojvfpAvjqyuzp-wWqdwIsDwA","AipsAlp9"],[28,"xwRnyKRnyqRJzPRMzWRG0GQZ0pQQzXQtz5RU0fRU0RRZ0KSX1ORw10Sg19Sc2gSm2ZT32lUT3JUF2iWK2mWv3DXD3EXj26Ye3dYh3uYc3ZZH3oZt3paX33aA4HaX3va53lb64BcB29ey38dJ3_fQ31fh","Ai4EAl4U"]],
  'brass.tuba': [59,[14,"mnUumnUrmnUomnUljpUhlcTLkyUjlkVakzWQljVpmWV8oPWeqGWGpaVurpVwrqVyoQZKm5cinodGp2drqubuqobXq-car1ddptmdsVk8rpj4r1mPq5m9rSn9sznft0nhtQqbtbpws8qkt9sztTpot6sftluwuRvYu6vQvrtAwDtzw-v7xguixuwMyfx7xivhycwwumxbxQv2y8xS0MyR0XvA0fu40ouw1Htdz6vLyxvFxPuexossu1tgvHug",""],[18,"uVQrxQRKwMRpxqQpzbPH0nPV1BPi18Qq2BQm2hQj3SQz3RRE1lSI16Sl2DTC2iTY29UT29Uy3KVx3MWb3pXR3bXm4eYK39Yn2hZF2_bA4Wal5QaL5Fbn5dbz52b_42go5Rc65kcv58d96NgT67dl62c467fq7ghL7se-8hhq8XhY8JgH8IhG8cfC8Ulk86ni8ItJ7Ztq7rth6FvT5ivv1ltj1ws5",""]],
  'wind.reed.saxophone.alto': [null,[49,"wKjKwyhlu_pCuzotwUoRudtdugwvsZwkqqwMtCvfsTt5tSvJrqvArothqpwNr7u-wwv6wrufwjwTxewnwewouvwMvov5uFvJsmv8sqwmtowLtbyevOxTutw2txxwusxLumwjvSwLv-wNwxudxkst","AEwOAHs4ALsQAMrnAOr5AQv_ATwYAXrMAYr0AatzAcu_"],[49,"1WcN1Rck1Vdb1fdx2YdQ2jfb2Ieg2Iez0oet0qd50ad4z8eazNfszefry1fSzRfn26ip3Si83fik23if2nkm2NiB12kE1gitztjM0PgU0Wh209ie1OjD1Fi50khy0Ris0Li60UoZ0dnr1jn-2po7","AE2HAH13ALzuAMzEAQ3AAT27AX0JAYzaAa0wAc1M"]],
  'wind.reed.saxophone.tenor': [null,[44,"whfgvsgvwJjRvNllxCopuWphtupcwtuOqmviqtulqvt7sLvUpuvprcvWpdtupHsevfsOt3u2svvFxUv6uju6vSuYv8siwPuouYtmtWvHssuusiw0sYxervwAsowEs1wfsfwZuWwvwNxFy1rMx1su","AEsIAHrdALryAQswATsvAXtc"],[44,"17ZW1yZe1kdT1hcf2Mcv2Fex1idR2adj2PeN0scx06dj08dM00c90hbvzAeiykeQ2shH3ThK2wgv3Yhb23k92ri62Ljh2OiN1VjU0bh00iiT1CgX17gG04hG1LiB1ZhV1Gi812kh2mmH4jmL2RnE2Rlg","AE2OAH2HAL0jAQ2fAT3KAX18Ac1W"]],
  'drum.timpani': [48,[26,"dAG4dAG4dAG4dAG4dAG4dAG4dAG4dAG4dAG4dAG4dAG4dAG4dAG4",""],[31,"2AF42AF42AF42AF42AF42AF42AF42AF4",""]],
  'pluck.harp': [47,[23,"cLWNcyVmdZU-dGT0czSqbgUZcEV1c9XRc8Zwd1aPcebldKcRcPhZcffvcPexcEc-ckdBcrd4cMjBbshUbXl9cQoadumOcSoHdJpXcOlabaj3c5rub1oqdysTcLvfftvKdvu9cBuHccv-cZu4dPvMbmtHdgt7b6t9bosxdJtQdFuJcYvBckulbJrJdMtxc4t_catMbws7dDtwdAtscBt5ccs_b1tAcQrDbzs7cWsUbooychrMbbrMa_prcNotb2n1cVphcHoDbYrBbAo9cgrAblmwdQr7cbqZbVt_bTpLbGqOcApVbvqjcDqcb0u0cRpj",""],[17,"j4VKj4VTj4Vdj4Vnj4Vxj4V6j4WEjZWOi7WYktWimfUBmwVHmyX8p3WOo5cBp2Y7qfdBrieKqmhkrxgasqels8cbsHecsBgPslkUsmkzq_kooKlOsSmqq3popeptnRmQnyksn3qsm-nioNroq-u5rLwLr1v4squotgv3s1uLrku8rdtmq1unq9ujpkrSr9u2rpvyrGuhqpvipPtfpvuhovtzoTsHm-s4nBstmnrtmqtFpRuRmkrZnIq9opr5m5pEmko_oorZnqrjnhpInfrQnnlLlkrcntoumSrblnqEnkrQmzqVmdtEm1sWn6vtnks5mOp_l5qjm3r2lBspkyvTiukZ",""]],
  'pluck.guitar.acoustic': [null,[40,"iwcsgtgUhQjKiDe1hyhqkWh3hSmYgEmGf0jlfJkDhilihAmifijygqk2gllmirh5jugCjMizklkGilpIifqViOpqhylIhtoUg4p2hEqPfXqEgxpzjCpzfJqDgNp3gXppgJo4fCoagBpUf3oNe1n1elohdcorhapQgConhcmJhHoFiAk1","AAgvAFhRAKf1APi2ATi_AYgD"],[40,"mxa2kUghl-d2mYYdlob4o5d8m7fYnjhom9gYmRhemfi3mhjOmxkKoKiaoDhfo1dwppYzpwcVqCjeoymbp0lepConoenJnmmVmDpMmfrVnGsTn0sgodqYkvnVkwq5lHrDlZn7mrmCmVpqpUnBlAn7l5okkelwnemDmPkcnJoynunSo3pv","AAlhAFoLAKluAPozATpuAYl6"]],
  'voice.soprano': [null,[55,"gfnSh5qLjdpEi-pAg9pNeHnYevm0fNnmgOnMfsoAgQnmiKqTezmGganDhRmFfrmbjnpEieobkxpSmiqAocqUohrEoepvp9pBq5p-sIp-",""],[55,"mvkppXjgowkcqLiapSimoKkYllihqNgqrGfnrdfJt5f4vJffuhgPuxf6vNf4wehPx8hkzYk6zolLzNkP02ir1shG1Ej92Zi-0vi-1ti-",""]],
} as const
const NOISE_DB = [88.75888984288491,106.26592387870545]
const DIGITS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
const SECTIONS: Record<string, number> = {
  'strings.violin': 30, 'strings.viola': 12, 'strings.cello': 10, 'strings.contrabass': 8,
}
const MODES = [1, 5.135622 / 3.831706, 6.380162 / 3.831706, 7.588342 / 3.831706, 8.771484 / 3.831706]
const EAR_HZ = [20, 50, 100, 200, 500, 1000, 2000, 2500, 3150, 4000, 5000, 8000, 10000, 11025]
const EAR_DB = [-39.6, -18.5, -12.4, -7.8, -2.1, 0, 3.5, 6.4, 8.2, 7.6, 3.7, -10.4, -11.7, -11]
const MGB_HZ = [50, 100, 200, 300, 400, 500, 750, 1000]
const MGB = [
  [28.25, 15.73, 8.01, 5.53, 4.39, 3.73, 3.73, 3.73],
  [13.50, 4.92, .40, -1.12, -1.88, -2.33, -2.85, -3],
  [8.85, 6.24, 5.17, 4.91, 4.79, 4.721, 4.721, 4.721],
  [.265, .228, .209, .204, .201, .200, .200, .200],
]
// End of compact source tables.

import { NOTE_FLAG_PIZZ, NOTE_FLAG_SLUR, NOTE_FLAG_TIE_STOP, NOTE_FLAG_TREMOLO, NOTE_FLAG_UNPITCHED,
  type ExtractedScoreRoster } from './occurrencePassageModel'

// Range reduction by binary exponent. The residuals use the atanh series
// on [1,2) and Taylor on [-ln(2)/2,ln(2)/2]. Inputs here are normal doubles.
const bits = new DataView(new ArrayBuffer(8))
export function log2Positive(x: number): number {
  bits.setFloat64(0, x)
  const hi = bits.getUint32(0)
  bits.setUint32(0, (hi & 0xfffff) | 0x3ff00000)
  const m = bits.getFloat64(0)
  const t = (m - 1) / (m + 1), u = t * t
  return (hi >>> 20) - 1023 + 2.8853900817779268 * t *
    (1 + u * (1/3 + u * (1/5 + u * (1/7 + u * (1/9 + u * (1/11 + u * (1/13 + u / 15)))))))
}
export function exp2(x: number): number {
  const n = Math.round(x), t = (x - n) * 0.6931471805599453
  bits.setUint32(0, (n + 1023) << 20)
  bits.setUint32(4, 0)
  return bits.getFloat64(0) * (1 + t * (1 + t/2 * (1 + t/3 * (1 + t/4 *
    (1 + t/5 * (1 + t/6 * (1 + t/7 * (1 + t/8 * (1 + t/9)))))))))
}
const fromDb = (db: number) => exp2(db * 0.33219280948873625)
const power = (x: number, a: number) => exp2(a * log2Positive(x))
const blend = (a: number, b: number, u: number) => a + (b - a) * u
const clamp = (v: number, hi: number) => Math.max(0, Math.min(v, hi))

type Sound = keyof typeof RADIATION
const modern = Object.keys(RADIATION) as Sound[]
const strings = Object.keys(SECTIONS) as Sound[]
const gmMap = new Map<number | null, Sound>(modern.map(k => [RADIATION[k][0], k]))
export function resolveRadiation(sound: string, gm: number): readonly Sound[] {
  const s = sound.toLowerCase().replace('violoncello', 'cello').replace('double-bass', 'contrabass')
    .replace('cor-anglais', 'english-horn').replace(/brass\.(french|natural)-horn/, 'brass.horn')
    .replace('clarinet.bass', 'bass-clarinet')
  if (s === 'strings.group') return strings
  if (s === 'brass.trombone' || s === 'brass.trombone.alto') return ['brass.trombone.tenor', 'brass.trombone.bass']
  if (s.startsWith('voice.')) return ['voice.soprano']
  for (const k of modern) if (s === k || s.startsWith(k + '.')) return [k]
  if (gm === 46 || gm === 49) return strings
  if (gm === 53) return ['voice.soprano']
  if (gm === 73) return ['wind.flutes.flute']
  const match = gmMap.get(gm)
  return match ? [match] : modern
}

function decode(s: string, i: number): number {
  return DIGITS.indexOf(s[i]) * 64 + DIGITS.indexOf(s[i + 1])
}
export function endpoint([first, data, patch]: readonly [number, string, string], midi: number, ordinary: boolean) {
  const offset = clamp(midi - first, data.length / 4 - 1)
  let db = decode(data, offset * 4)
  if (ordinary) for (let i = 0; i < patch.length; i += 4) {
    if (decode(patch, i) === offset) db = decode(patch, i + 2)
  }
  return { db: db / 32, alpha: (decode(data, offset * 4 + 2) - 1500) / 100 }
}

const N = 28
const erb = (hz: number) => 24.7 * (1 + .00437 * hz)
const lo = log2Positive(erb(50)), step = (log2Positive(erb(10500)) - lo) / N
const center = (i: number) => (exp2(lo + (i + .5) * step) / 24.7 - 1) / .00437
function logInterp(f: number, hz: number[], v: number[]) {
  for (let i = 1; i < hz.length; i++) if (f <= hz[i]) {
    return blend(v[i - 1], v[i], clamp(log2Positive(f / hz[i - 1]) / log2Positive(hz[i] / hz[i - 1]), 1))
  }
  return v[v.length - 1]
}

// Moore–Glasberg–Baer partial specific loudness, with the common
// normalization factor omitted (it cancels in the active-cluster scale).
function compressor(f: number) {
  const [q, k, a, alpha] = MGB.map(row => logInterp(f, MGB_HZ, row))
  const Q = fromDb(q), K = fromDb(k), G = fromDb(3.73 - q), zero = power(a, alpha)
  const limit = power(G * 1e10 + a, alpha) - zero
  const F = (x: number) => x > 1e10 ? limit * Math.sqrt(x / 1e10) : power(G * x + a, alpha) - zero
  const fq = F(Q)
  return (s: number, m: number) => {
    if (s <= 0) return 0
    const h = Q + K * m, threshold = F(m + h)
    if (s >= h) return F(m + s) - (threshold - fq) * power(h / s, .3)
    const u = 2 * s / (s + h), base = F(m)
    return fq * u * Math.sqrt(u) * Math.max(0, F(m + s) - base) / (threshold - base)
  }
}

// Tabulate the cochlear nonlinearity by total excitation and signal fraction.
// Four samples per octave. Interpolate the fraction before assigning shares.
const levels = 176, fractions = 64
const banks = new Map<number, Float32Array>()
// Round positive normal doubles to the nearest quarter-octave with
// geometric midpoints. Use the exponent directly in the inner loop.
const cuts = [.125,.375,.625,.875].map(e => {
  bits.setFloat64(0,exp2(e))
  return bits.getUint32(0) & 0xfffff
})
function bankOffset(x: number) {
  if (x <= .015625) return 0
  bits.setFloat64(0,x)
  const word = bits.getUint32(0), m = word & 0xfffff
  const frac = m < cuts[1] ? (m < cuts[0] ? 0 : 1) : m < cuts[2] ? 2 : m < cuts[3] ? 3 : 4
  return Math.min(levels-1, 4*((word >>> 20)-1023+6)+frac) * (fractions+1)
}
const bands = Array.from({ length: N }, (_, i) => {
  const f = Math.min(1000, center(i))
  let bank = banks.get(f)
  if (!bank) {
    bank = new Float32Array(levels * (fractions + 1))
    const partial = compressor(f)
    for (let l = 0; l < levels; l++) {
      const total = exp2(l / 4 - 6)
      for (let j = 1; j <= fractions; j++) {
        const s = total * j / fractions
        bank[l * (fractions + 1) + j] = partial(s, total - s)
      }
    }
    banks.set(f, bank)
  }
  return bank
})

// roex(p,g). Upward spread depends on the radiated level in the source
// filter. Tabulate at 2 dB spacing and truncate negligible skirts.
const radius = 4, width = 2 * radius + 1
const filters = Array.from({ length: 61 }, (_, l) => {
  const h = new Float64Array(N * width)
  for (let i = 0; i < N; i++) {
    const src = center(i)
    for (let j = Math.max(0,i-radius); j <= Math.min(N-1,i+radius); j++) {
      const cf = center(j), p = 4 * cf / erb(cf)
      const slope = src >= cf ? p : Math.max(.1, p * (1 - .35 * (2*l - 51) * erb(1000) / 4000))
      const v = slope * Math.abs(src - cf) / cf
      h[i * width + j - i + radius] = (1 + v) * exp2(-1.4426950408889634 * v)
    }
  }
  return h
})

export interface AcousticNote {
  readonly b: number
  readonly midi: number
  readonly dyn: number
  readonly flags: number
  readonly onTick: number
  readonly sSec: number
}
// Register geometry is independent of dynamics and orchestration.
function harmonicGrid(midi: number, modal: boolean) {
  const f0 = 440 * exp2((midi - 69) / 12)
  const count = modal ? MODES.length : Math.max(1, Math.min(128, Math.floor(11025 / f0)))
  const logRatio = new Float64Array(count), gain = new Float64Array(count), bin = new Float64Array(count)
  for (let i = 0; i < count; i++) {
    const ratio = modal ? MODES[i] : i+1, hz = f0 * ratio
    logRatio[i] = log2Positive(ratio)
    bin[i] = clamp((log2Positive(erb(hz)) - lo) / step - .5, N-1)
    gain[i] = fromDb(logInterp(hz, EAR_HZ, EAR_DB))
  }
  return { logRatio, gain, bin }
}
const harmonicGrids = Array.from({length: 128}, (_,midi) => harmonicGrid(midi,false))

function spectrum(keys: readonly Sound[], note: AcousticNote): Float64Array {
  const { midi, flags, dyn } = note
  const z = dyn < 0 ? .5 : clamp((dyn - 2) / 5, 1)
  const out = new Float64Array(N)
  // Free field, 12 m, 400 rayl, 20 µPa reference.
  const distanceGain = 1 / (4 * Math.PI * 12 * 12)
  if (midi < 0 || (flags & NOTE_FLAG_UNPITCHED)) {
    const mass = fromDb(blend(NOISE_DB[0], NOISE_DB[1], z)) * distanceGain / 3
    for (let i = 0; i < N; i++) {
      const f = center(i), left = center(i - .5), right = center(i + .5)
      for (const [a, b] of [[50,250], [250,2000], [2000,10500]]) {
        out[i] += mass * fromDb(logInterp(f, EAR_HZ, EAR_DB)) * Math.max(0, Math.min(b,right)-Math.max(a,left)) / (b-a)
      }
    }
    return out
  }
  const ordinary = !(flags & (NOTE_FLAG_SLUR | NOTE_FLAG_TREMOLO | NOTE_FLAG_PIZZ))
  const modal = keys.length === 1 && keys[0] === 'drum.timpani'
  const grid = modal ? harmonicGrid(midi,true) : harmonicGrids[midi] ?? harmonicGrid(midi,false)
  const harmonics = grid.bin.length
  const partials = new Float64Array(harmonics)
  for (const k of keys) {
    const [, pp, ff] = RADIATION[k], a = endpoint(pp, midi, ordinary), b = endpoint(ff, midi, ordinary)
    const alpha = blend(a.alpha,b.alpha,z)
    let sum = 0
    for (let i = 0; i < harmonics; i++) {
      partials[i] = exp2(-alpha * grid.logRatio[i])
      sum += partials[i]
    }
    const gain = distanceGain * fromDb(blend(a.db,b.db,z)) / (sum * keys.length)
    for (let i = 0; i < harmonics; i++) {
      const x = grid.bin[i]
      const j = Math.floor(x), mass = gain * partials[i] * grid.gain[i]
      out[j] += mass * (1 - (x-j))
      if (j+1 < N) out[j+1] += mass * (x-j)
    }
  }
  return out
}

// Project each spectral line distribution once per register, dynamic,
// articulation and active section size. The masker is still recomputed
// from the complete simultaneous excitation in each atom.
function excitation(src: Float64Array, heads: number) {
  const y = new Float64Array(N)
  for (let j = 0; j < N; j++) {
    const x = src[j] * heads
    if (x <= 0) continue
    const h = filters[clamp(Math.round(1.50514997832 * log2Positive(Math.max(1,x))),60)]
    const base = j * width - j + radius
    for (let k = Math.max(0,j-radius); k <= Math.min(j+radius,N-1); k++) y[k] += x * h[base+k]
  }
  let first = 0, stop = N
  while (first < stop && !y[first]) first++
  while (stop > first && !y[stop-1]) stop--
  return { y, first, stop }
}

export interface AcousticGroup {
  loudness: number
  shares: number[]
  blocks: number[]
}

/** Per-movement scratch. Every simultaneous pitch class owns one budget.
 * The optional group trace is for checking conservation outside the hot loop. */
export function createAcousticPrior(roster: ExtractedScoreRoster) {
  const pools = new Map<string, number>(), counts: number[] = []
  type Response = ReturnType<typeof excitation>
  const cache = new Map<string, Map<number, Map<number, Response>>>()
  const voices = roster.blocks.map(({ partId }) => {
    const p = roster.partById.get(partId)
    const keys = resolveRadiation(p?.instrumentSound ?? '', p?.midiProgram ?? 0)
    const section = keys.every(k => SECTIONS[k])
    const poolId = (name: string) => {
      if (!pools.has(name)) { pools.set(name, counts.length); counts.push(SECTIONS[name] ?? 1) }
      return pools.get(name)!
    }
    const ids = (section ? keys : ['part:' + partId]).map(poolId)
    const noise = [poolId('noise:' + partId)]
    const key = keys.join(',')
    let responses = cache.get(key)
    if (!responses) { responses = new Map(); cache.set(key,responses) }
    return { keys, ids, noise, responses }
  })
  const requests = new Float64Array(counts.length)
  const mix = new Float64Array(N), signal = new Float64Array(N), weight = new Float64Array(N)
  const level = new Int32Array(N), fractionScale = new Float64Array(N)
  const excited: Response[] = []
  const allocation: number[][] = []
  const groups: number[] = [], next: number[] = [], key: number[] = []
  const byBlock = new Float64Array(voices.length)
  return (notes: readonly AcousticNote[], time: number, clusters: number, trace?: AcousticGroup[], duration = 0) => {
    byBlock.fill(0)
    requests.fill(0)
    mix.fill(0)
    let ng = 0
    for (let i = 0; i < notes.length; i++) {
      const n = notes[i], v = voices[n.b]
      const isUnp = n.midi < 0 || (n.flags & NOTE_FLAG_UNPITCHED) !== 0
      const ids = allocation[i] = isUnp ? v.noise : v.ids
      if (ids.length === 1) requests[ids[0]]++
      else for (const id of ids) requests[id] += 1 / ids.length
      const pc = isUnp ? 12 : ((n.midi % 12) + 12) % 12
      const groupKey = n.onTick * 16 + pc
      let g = 0
      while (g < ng && key[g] !== groupKey) g++
      if (g === ng) { key[ng++] = groupKey; groups[g] = -1 }
      next[i] = groups[g]
      groups[g] = i
    }
    for (let i = 0; i < notes.length; i++) {
      const n = notes[i], v = voices[n.b]
      let heads = 0
      const ids = allocation[i]
      if (ids.length === 1) heads = counts[ids[0]] / requests[ids[0]]
      else for (const id of ids) heads += counts[id] / (requests[id] * ids.length)
      const articulation = n.flags & (NOTE_FLAG_SLUR | NOTE_FLAG_TREMOLO | NOTE_FLAG_PIZZ)
      const code = (n.midi + 1) * 128 + (n.dyn + 1) * 8 + (articulation ? 2 : 0) + (n.flags & NOTE_FLAG_UNPITCHED)
      let bank = v.responses.get(heads)
      if (!bank) { bank = new Map(); v.responses.set(heads,bank) }
      let response = bank.get(code)
      if (!response) {
        response = excitation(spectrum(v.keys,n),heads)
        bank.set(code,response)
      }
      excited[i] = response
      const {y,first,stop} = response
      for (let j = first; j < stop; j++) mix[j] += y[j]
    }
    for (let j = 0; j < N; j++) {
      level[j] = bankOffset(mix[j])
      fractionScale[j] = mix[j] > 0 ? fractions / mix[j] : 0
    }
    let sum = 0
    for (let g = 0; g < ng; g++) {
      const first = groups[g], multiple = next[first] >= 0
      const s = multiple ? signal : excited[first].y
      if (multiple) {
        s.fill(0)
        for (let i = first; i >= 0; i = next[i]) for (let j = 0; j < N; j++) s[j] += excited[i].y[j]
      }
      let loudness = 0
      const stop = multiple ? N : excited[first].stop
      for (let j = multiple ? 0 : excited[first].first; j < stop; j++) {
        const x = Math.min(fractions, s[j] * fractionScale[j]), k = Math.min(fractions-1, x|0)
        const bank = bands[j], idx = level[j]+k
        const p = blend(bank[idx],bank[idx+1],x-k)
        loudness += p
        if (multiple) weight[j] = s[j] ? p / s[j] : 0
      }
      const record = trace && { loudness, blocks: [] as number[], shares: [] as number[] }
      let remainder = 1
      for (let i = first; i >= 0; i = next[i]) {
        let share = remainder
        if (next[i] >= 0) {
          let contribution = 0
          for (let j = 0; j < N; j++) contribution += weight[j] * excited[i].y[j]
          share = loudness > 0 ? clamp(contribution / loudness, remainder) : 0
          remainder -= share
        }
        const n = notes[i]
        // Average the triangular attack envelope over the atom. A long
        // held note still gets its initial transient, never a tied repeat.
        const remaining = n.flags & NOTE_FLAG_TIE_STOP ? 0 : clamp(.18 - (time - n.sSec), .18)
        const overlap = Math.min(remaining, duration)
        const attack = duration > 0 ? (remaining - .5 * overlap) * overlap / (.18 * duration) : remaining / .18
        const value = loudness * share * (1 + .45 * attack)
        byBlock[n.b] += value
        sum += value
        if (record) {
          const slot = record.blocks.indexOf(n.b)
          if (slot < 0) { record.blocks.push(n.b); record.shares.push(share) }
          else record.shares[slot] += share
        }
      }
      if (trace && record) trace.push(record)
    }
    if (sum > 0) for (let b = 0; b < byBlock.length; b++) byBlock[b] *= clusters / sum
    return byBlock
  }
}
